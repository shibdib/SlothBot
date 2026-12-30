/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Centralized terminal transfer planner and executor.
 */

const state = require('termState');
const {
    getRoomKeepAmount,
    getPressureProtectAmount,
    getOperationalProtectAmount,
    getRoomOperationalNeed,
    isHubRoom,
    boostSet,
    compressedSet,
    warehouseAmount,
    isCombatT3Boost,
    combatExportFloor,
    combatDefenseReserve,
    isCombatBufferRoom,
} = require('termKeep');
const {getDerivedCommodityAmount} = require('termCache');
const FactoryControl = require('module.factoryController');
const {
    getColonyRole,
    isCoreRoom,
    isLaunchRoom,
    pickFunnelRoom,
    isFunnelRoom
} = require('module.colonyProfile');
const {ENERGY_ACCRUAL_FLOOR, liquidSpend} = require('spawnFlow');
const profiler = require('tools.profiler');
const termNodes = require('termNodes');

const RESOURCE_SEND_MAX = 5000;
const PRESSURE_SEND_MAX = 25000;
const RESOURCE_SEND_MIN = 100;
const BATTERY_SEND_MIN = 50;
const ENERGY_SEND_MIN = 5000;
const ENERGY_INBOUND_MIN = 1000;
const PRESSURE_DEST_FREE_MIN = 5000;
const PARK_TERMINAL_USED_MAX = 0.5;
const PARK_STORAGE_FREE_MIN = 0.2;
const DEST_TERMINAL_BUSY = 0.7;
// Planner CPU gate. Skip planning when the tick already used this share of the
// CPU limit, or when the bucket is under the steady floor (see the rollback of PR 610).
const PLAN_CPU_FRACTION = 0.8;
const PLAN_BUCKET_FLOOR = 7000;
// Ally minerals still travel farther than energy. Energy and batteries use
// module.energyGovernor fee caps (25% ordinary, 35% rescue, 50% battery cargo).
const ALLY_FEE_MAX = 0.75;
// Ordinary surplus only gifts energy/battery when the ally marks it this urgent.
const ALLY_ENERGY_PRIORITY_MIN = 0.9;
// Empire fills and hub pulls. 0.5 covers ~20 rooms so a frontier can supply the core.
const EMPIRE_FEE_MAX = 0.5;
const FRONTIER_EVAC_STORAGE_FREE = 0.2;
// Balancing sends are 5k–10k. Donate and request use liquid energy against
// rawEnergyTarget, with an enter line and a lower exit line (energyGovernor).
// A room that just sent stays a donor; a room that just asked keeps asking
// until the exit. Battery-padded energyState does not open either side.
// Heap only. Blocks the reverse of an owned send for 1200 ticks.
// Every owned-room send of any resource and kind arms it, and every planner
// and executeTransfer consult it. Only a transfer tagged emergency (the
// energy rescue planners) may reverse a recent send.
const ENERGY_FLOW_COOLDOWN = 1200;

// Pressure outranks hub/ally consolidation so overfull rooms evacuate first.
const PRIORITY_RANK = {urgent: 0, pressure: 1, battery: 2, energy: 3, resource: 4, ally: 5, hub: 6};

/**
 * Bulk overstock only (storage nearly full). Matches termInventory.isCapacityPressured:
 * free storage means labTech should pull terminal → storage, not network-dump.
 */
function isRoomCapacityPressured(room) {
    if (!room) return false;
    const storage = room.storage;
    if (storage) {
        return storage.store.getFreeCapacity() < STORAGE_CAPACITY * 0.1;
    }
    const terminal = room.terminal;
    if (!terminal) return false;
    return terminal.store.getFreeCapacity() < TERMINAL_CAPACITY * 0.15;
}

/**
 * A core or hub destination counts as a warehouse only with real storage
 * headroom. A full core falls through to destParkFree or underKeep.
 */
function warehouseHasRoom(room) {
    if (!room) return false;
    const storage = room.storage;
    if (!storage) return true;
    return storage.store.getFreeCapacity() >= STORAGE_CAPACITY * PARK_STORAGE_FREE_MIN;
}

/**
 * A core or hub whose storage is under the park floor is never a pressure or
 * hub sink, even when it still has keep demand to fill.
 */
function warehouseFull(room) {
    return (isCoreRoom(room) || isHubRoom(room)) && !warehouseHasRoom(room);
}

function shouldEvacuateToHub(room) {
    if (isRoomCapacityPressured(room)) return true;
    const role = getColonyRole(room);
    if (role !== 'frontier' && role !== 'outpost') return false;
    if (room.storage) {
        return room.storage.store.getFreeCapacity() < STORAGE_CAPACITY * FRONTIER_EVAC_STORAGE_FREE;
    }
    return !!(room.terminal && room.terminal.store.getUsedCapacity() > TERMINAL_CAPACITY * DEST_TERMINAL_BUSY);
}

function getRoomLabNeeds(room) {
    if (room._labNeedsTick === Game.time && room._labNeeds) return room._labNeeds;
    const needs = new Set();
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const mem = labs[i].memory;
        if (mem && mem.itemNeeded) needs.add(mem.itemNeeded);
    }
    room._labNeeds = needs;
    room._labNeedsTick = Game.time;
    return needs;
}

function compressedUnpackDemandBag(room) {
    if (!room || !room.factory) return null;
    if (room._unpackDemandTick === Game.time) return room._unpackDemand;
    const bag = Object.create(null);
    const compressed = compressedSet();
    if (compressed) {
        const {buildEquivalenceMap} = require('termNetwork');
        const eq = buildEquivalenceMap();
        for (const resource of compressed) {
            if (resource === RESOURCE_BATTERY) continue;
            const entries = eq[resource];
            if (!entries || !entries.length) continue;
            let extra = 0;
            for (let i = 0; i < entries.length; i++) {
                const {base, ratio} = entries[i];
                if (!base || !ratio) continue;
                const mineralNeed = getRoomKeepAmount(room, base) || 0;
                const mineralHave = warehouseAmount(room, base);
                extra = Math.max(extra, Math.ceil(Math.max(0, mineralNeed - mineralHave) / ratio));
            }
            if (extra) bag[resource] = extra;
        }
    }
    room._unpackDemand = bag;
    room._unpackDemandTick = Game.time;
    return bag;
}

function compressedUnpackDemand(room, resource) {
    if (!room || !room.factory || resource === RESOURCE_BATTERY) return 0;
    const bag = compressedUnpackDemandBag(room);
    return (bag && bag[resource]) || 0;
}

function getRoomResourceDemand(room, resource) {
    if (!room || !resource) return 0;
    if (!room._resDemand || room._resDemandTick !== Game.time) {
        room._resDemand = Object.create(null);
        room._resDemandTick = Game.time;
    }
    const cached = room._resDemand[resource];
    if (cached !== undefined) return cached;
    // Keep includes launch combat T3 stockpiles and hub non-combat warehouses.
    let need = getRoomKeepAmount(room, resource);
    if (getRoomLabNeeds(room).has(resource)) need = Math.max(need, REACTION_AMOUNT);
    if (resource === RESOURCE_BATTERY) {
        need = Math.max(need, FactoryControl.factoryBatteryInboundNeed(room));
    }
    need = Math.max(need, compressedUnpackDemand(room, resource));
    room._resDemand[resource] = need;
    return need;
}

function inboundMineralEquivalent(roomName, resource) {
    let total = inboundOf(roomName, resource);
    if (!BASE_MINERALS.includes(resource) && resource !== RESOURCE_GHODIUM) return total;
    const forms = compressedFormsOf(resource);
    for (let i = 0; i < forms.length; i++) {
        total += inboundOf(roomName, forms[i].product) * forms[i].ratio;
    }
    return total;
}

function getRoomEffective(room, resource) {
    if (!room || !resource) return 0;
    if (!room._effAmt || room._effAmtTick !== Game.time) {
        room._effAmt = Object.create(null);
        room._effAmtTick = Game.time;
    }
    const cached = room._effAmt[resource];
    if (cached !== undefined) return cached;
    let amount = warehouseAmount(room, resource);
    // Bars only count where a factory can unpack them. RCL6 labs have no factory.
    if ((BASE_MINERALS.includes(resource) || resource === RESOURCE_GHODIUM) && room.factory) {
        amount += getDerivedCommodityAmount(room, resource);
    }
    room._effAmt[resource] = amount;
    return amount;
}

/** Liquid spend grade. Does not read battery-padded energyState. */
function liquidGrade(room) {
    if (!room) return 2;
    return liquidSpend(room).grade;
}

function cheapRawEnergy(room) {
    if (!room) return 0;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) return room._rawEnergy;
    return warehouseAmount(room, RESOURCE_ENERGY);
}

function getExportFloor(room, resource, pressureRelief = false) {
    if (pressureRelief) {
        const protect = getPressureProtectAmount(room, resource);
        return isFinite(protect) ? protect : Infinity;
    }
    // Launch combat T3 exports above the 3k–10k working stock. A fresh hold
    // can still send below that (fast lane). Other boosts keep their floor.
    // Rooms whose keep is only operational still donate surplus to labs elsewhere.
    const boosts = boostSet();
    if (boosts && boosts.has(resource)) {
        // A room never exports below what it would import. Lab inputs pull a
        // full REACTION_AMOUNT (getRoomResourceDemand), so the export floor
        // holds that too. With the old 3k floor a room between 3k and 10k
        // was a sink and a source at once, and rooms sharing a reagent
        // relayed it in loops (A->B->C->A), paying fees each hop.
        const labHold = getRoomLabNeeds(room).has(resource) ? REACTION_AMOUNT : 0;
        if (isCombatT3Boost(resource) && isLaunchRoom(room)) {
            return Math.max(combatExportFloor(room, resource), labHold);
        }
        const protect = getOperationalProtectAmount(room, resource) || 0;
        // A reserved siege wave outranks this room's own stockpile until
        // the staging room covers it. Lab work here stays protected.
        // The market hub's global setpoint is a shelf, not a lock: a staging
        // pad or a short launch room may take a wave while the empire is
        // still under that shelf. An attacked hub keeps its defense reserve.
        try {
            const siege = require('siegeReserve');
            if (siege.reservedElsewhere(room.name, resource)) return Math.max(protect, labHold);
            if (isCombatT3Boost(resource) && isCombatBufferRoom(room)
                && siege.remoteCombatShort(room.name, resource)) {
                return Math.max(combatDefenseReserve(room, resource), labHold);
            }
        } catch (e) { /* reservation optional */
        }
        return Math.max(getRoomKeepAmount(room, resource) || 0, protect, labHold);
    }
    return getRoomResourceDemand(room, resource) || 0;
}

function getTerminalExportable(room, resource, pressureRelief = false) {
    const terminal = room.terminal;
    if (!terminal || resource === RESOURCE_ENERGY) return 0;

    const inTerminal = terminal.store[resource] || 0;
    if (!inTerminal) return 0;

    const floor = getExportFloor(room, resource, pressureRelief);
    if (!isFinite(floor)) return 0;

    const effective = getRoomEffective(room, resource);
    const available = Math.min(inTerminal, Math.max(0, effective - floor));
    const maxSend = pressureRelief ? PRESSURE_SEND_MAX : RESOURCE_SEND_MAX;
    return Math.min(available, maxSend);
}

/**
 * When the empire has surplus, any terminal may donate down to the protect
 * floor (labs/boosts/hub keep). Local keep no longer blocks ally offload.
 * Empire shortage: minerals/boosts are not donated.
 */
function getAllyProtectAmount(room, resource) {
    const protect = getPressureProtectAmount(room, resource);
    if (resource === RESOURCE_BATTERY) {
        return Math.max(isFinite(protect) ? protect : 0, getRoomResourceDemand(room, resource) || 0);
    }
    return protect;
}

function getAllyExportable(room, resource, ledger) {
    const terminal = room.terminal;
    if (!terminal || resource === RESOURCE_ENERGY) return 0;

    const inTerminal = terminal.store[resource] || 0;
    if (!inTerminal) return 0;

    if (resource !== RESOURCE_BATTERY) {
        const {canEmpireSell} = require('termNetwork');
        if (!canEmpireSell(resource, ledger)) return 0;
    }

    const protect = getAllyProtectAmount(room, resource);
    if (!isFinite(protect)) return 0;

    const effective = getRoomEffective(room, resource);
    const available = Math.min(inTerminal, Math.max(0, effective - protect));
    return Math.min(available, RESOURCE_SEND_MAX);
}

function destTerminalBusy(room) {
    const terminal = room?.terminal;
    if (!terminal) return true;
    return terminal.store.getUsedCapacity() > TERMINAL_CAPACITY * DEST_TERMINAL_BUSY;
}

function destParkFree(room, resource, inbound) {
    const terminal = room?.terminal;
    if (!terminal) return 0;
    const destFree = terminal.store.getFreeCapacity(resource) - inbound;
    if (destFree < PRESSURE_DEST_FREE_MIN) return 0;
    if (terminal.store.getUsedCapacity() > TERMINAL_CAPACITY * PARK_TERMINAL_USED_MAX) return 0;
    const storage = room.storage;
    if (storage && storage.store.getFreeCapacity() < STORAGE_CAPACITY * PARK_STORAGE_FREE_MIN) return 0;
    return destFree;
}

function canUseTerminal(roomName) {
    // An evacuating room neither sends nor receives through the planners.
    // module.evacuate drives its terminal directly.
    const rm = typeof Memory !== 'undefined' && Memory.rooms ? Memory.rooms[roomName] : null;
    if (rm && rm.evacuate) return false;
    return !state.usedTerminals[roomName] || state.usedTerminals[roomName].tick <= Game.time;
}

const txFactorByPair = Object.create(null);
// resource|from>to -> Game.time of the last owned send. Global reset clears it.
const energyFlow = Object.create(null);
// Battery-only destination cooldown. planBatteryTransfers reads it; canUseTerminal never does.
const batteryDestLock = Object.create(null);
const BATTERY_DEST_LOCK = 500;
let termHoldTick = -1;
let termHoldIndex = null;

function isOwnedRoomName(name) {
    if (!name) return false;
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has) return MY_ROOM_SET.has(name);
    return typeof MY_ROOMS !== 'undefined' && MY_ROOMS.includes(name);
}

function noteOwnedFlow(from, to, resource) {
    if (!from || !to || from === to || !resource) return;
    if (!isOwnedRoomName(from) || !isOwnedRoomName(to)) return;
    energyFlow[resource + '|' + from + '>' + to] = Game.time;
}

function pruneEnergyFlow() {
    const cutoff = Game.time - ENERGY_FLOW_COOLDOWN;
    for (const key in energyFlow) {
        if (energyFlow[key] <= cutoff) delete energyFlow[key];
    }
}

/** True when `to` shipped this resource to `from` inside the cooldown. */
function recentReverseSend(from, to, resource) {
    const tick = energyFlow[resource + '|' + to + '>' + from];
    return tick !== undefined && Game.time - tick < ENERGY_FLOW_COOLDOWN;
}

/**
 * Skip a balancing candidate that would reverse a recent owned send.
 * A critical dest (liquid grade 0, raw at half the operating target) still
 * pulls. A room that is only a send or two under target does not, so the
 * pair cannot trade the same energy back inside the cooldown.
 */
function balancePairBlocked(from, to, resource, destRoom) {
    if (resource === RESOURCE_ENERGY && destRoom && liquidGrade(destRoom) <= 0) return false;
    return recentReverseSend(from, to, resource);
}

/**
 * True when this transfer would reverse a recent owned send. Applies to every
 * kind. Only a transfer tagged emergency passes.
 */
function transferReverseBlocked(transfer) {
    if (!transfer || transfer.emergency) return false;
    return balancePairBlocked(transfer.from, transfer.to, transfer.resource, Game.rooms[transfer.to]);
}

function roomsHoldingInTerminal(resource) {
    if (termHoldTick !== Game.time) {
        termHoldTick = Game.time;
        termHoldIndex = Object.create(null);
        const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
        for (let i = 0; i < names.length; i++) {
            const room = Game.rooms[names[i]];
            const term = room && room.terminal;
            if (!term || !term.store) continue;
            for (const res in term.store) {
                if (!(term.store[res] > 0)) continue;
                let list = termHoldIndex[res];
                if (!list) list = termHoldIndex[res] = [];
                list.push(names[i]);
            }
        }
    }
    return (termHoldIndex && termHoldIndex[resource]) || [];
}

function terminalHeldResources() {
    roomsHoldingInTerminal(RESOURCE_ENERGY);
    const out = [];
    if (!termHoldIndex) return out;
    for (const resource in termHoldIndex) {
        if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) continue;
        out.push(resource);
    }
    return out;
}

function txCost(from, to, amount) {
    if (!from || !to || !(amount > 0)) return 0;
    if (from === to) return 0;
    const key = from + ':' + to;
    let factor = txFactorByPair[key];
    if (factor === undefined) {
        factor = 1 - Math.exp(-Game.map.getRoomLinearDistance(from, to) / 30);
        txFactorByPair[key] = factor;
    }
    return Math.ceil(amount * factor);
}

function maxAffordableByEnergy(from, to, energy) {
    if (energy <= 0) return 0;
    const factor = 1 - Math.exp(-Game.map.getRoomLinearDistance(from, to) / 30);
    if (factor <= 0) return energy;
    return Math.floor(energy / factor);
}

function minSendAmount(resource) {
    return resource === RESOURCE_BATTERY ? BATTERY_SEND_MIN : RESOURCE_SEND_MIN;
}

function clampSendToEnergy(from, to, resource, amount, energy) {
    const minSend = minSendAmount(resource);
    if (amount < minSend || energy <= 0) return 0;
    while (amount >= minSend) {
        const fee = txCost(from, to, amount);
        const need = (resource === RESOURCE_ENERGY ? amount : 0) + fee;
        if (need <= energy) return amount;
        amount = Math.floor(amount * 0.75);
    }
    return 0;
}

function scoreTransfer(need, cost, bonus = 0) {
    return need / (1 + cost) + bonus;
}

let inboundIndex = null;

function resetInboundIndex() {
    inboundIndex = Object.create(null);
}

function inboundOf(roomName, resource) {
    if (!inboundIndex || !roomName || !resource) return 0;
    const bag = inboundIndex[roomName];
    return (bag && bag[resource]) || 0;
}

function siegeStagingSend(destName, resource) {
    if (!destName || !isCombatT3Boost(resource)) return false;
    try {
        return require('siegeReserve').combatDestShort(destName, resource);
    } catch (e) {
        return false;
    }
}

// Returns true when the transfer was queued, false when a fee or budget gate rejected it.
function addTransfer(transfers, transfer) {
    if (transfer.amount < minSendAmount(transfer.resource)) return false;
    const dest = termNodes.resolveDest(transfer.from, transfer.to, {noHop: !!transfer.ally});
    if (!dest) return false;
    transfer.to = dest;
    if (transfer.resource !== RESOURCE_ENERGY && transfer.resource !== RESOURCE_BATTERY && transfer.resource !== RESOURCE_OPS) {
        const kind = transfer.kind;
        const siege = kind === 'siege';
        const emergency = kind === 'urgent' || kind === 'pressure' || kind === 'rescue' || siege;
        const room = Game.rooms[transfer.from];
        const energy = (room && room.terminal && room.terminal.store[RESOURCE_ENERGY]) || 0;
        const fee = txCost(transfer.from, transfer.to, transfer.amount);
        // A siege pad waiting on T3 pays the fee from whatever energy is
        // actually in the terminal. The 15k buffer is for ordinary deals.
        if (siege) {
            if (fee > energy) return false;
        } else if (!emergency) {
            let allowed = true;
            try {
                allowed = require('termBudget').mineralFeeAllowed(energy, fee, {emergency: false, room: room});
            } catch (e) { /* budget module optional */
            }
            if (!allowed) return false;
        }
    }
    transfers.push(transfer);
    if (!inboundIndex) inboundIndex = Object.create(null);
    let bag = inboundIndex[transfer.to];
    if (!bag) bag = inboundIndex[transfer.to] = Object.create(null);
    bag[transfer.resource] = (bag[transfer.resource] || 0) + transfer.amount;
    return true;
}

const transferStats = {
    planResourceCalls: 0,
    profileWalks: 0,
    demandIndexHits: 0,
    fullPlans: 0,
    deltaPlans: 0,
    reusedPlans: 0,
};

function resetTransferStats() {
    transferStats.planResourceCalls = 0;
    transferStats.profileWalks = 0;
    transferStats.demandIndexHits = 0;
    transferStats.fullPlans = 0;
    transferStats.deltaPlans = 0;
    transferStats.reusedPlans = 0;
}

function planResourceTransfers(transfers, resource, profiles, options = {}) {
    transferStats.planResourceCalls++;
    const {pressureRelief = false, kind = 'resource', bonus = 0, sourceNames = null} = options;
    const deficits = [];

    let destList = profiles;
    try {
        const {roomsDemanding} = require('termNetwork');
        const names = roomsDemanding(resource);
        if (names) {
            transferStats.demandIndexHits++;
            destList = [];
            for (let i = 0; i < names.length; i++) destList.push({name: names[i]});
            if (!destList.length) return;
        }
    } catch (e) { /* demand index optional */ }
    transferStats.profileWalks += destList.length;

    for (const profile of destList) {
        const room = Game.rooms[profile.name];
        if (!room?.terminal || !canUseTerminal(profile.name)) continue;
        const demand = getRoomResourceDemand(room, resource);
        if (!demand) continue;
        const effective = getRoomEffective(room, resource);
        const inbound = inboundMineralEquivalent(profile.name, resource);
        const need = demand - effective - inbound;
        if (need < RESOURCE_SEND_MIN) continue;
        deficits.push({name: profile.name, need, demand});
    }

    deficits.sort((a, b) => b.need - a.need);

    const exportable = [];
    const holders = roomsHoldingInTerminal(resource);
    for (let i = 0; i < holders.length; i++) {
        const name = holders[i];
        if (sourceNames && !sourceNames.has(name)) continue;
        const room = Game.rooms[name];
        if (!room?.terminal || !canUseTerminal(name)) continue;
        const amount = getTerminalExportable(room, resource, pressureRelief);
        if (amount < RESOURCE_SEND_MIN) continue;
        exportable.push({name, amount});
    }

    for (const dest of deficits) {
        const destRoom = Game.rooms[dest.name];
        const destFree = destRoom.terminal.store.getFreeCapacity(resource);
        if (destFree < RESOURCE_SEND_MIN) continue;
        if (isRoomCapacityPressured(destRoom)) continue;
        // Don't park keep-fills into an already busy satellite terminal.
        // Operational lab need, core warehouses, and launch combat stockpiles still accept.
        if (destTerminalBusy(destRoom)
            && !getRoomLabNeeds(destRoom).has(resource)
            && !getRoomOperationalNeed(destRoom, resource)
            && !isCoreRoom(destRoom)
            && getRoomKeepAmount(destRoom, resource) <= (getRoomOperationalNeed(destRoom, resource) || 0)) continue;

        const remaining = Math.min(dest.need, destFree, RESOURCE_SEND_MAX);
        const candidates = [];

        for (const src of exportable) {
            if (src.name === dest.name || src.amount < RESOURCE_SEND_MIN) continue;
            const amount = Math.min(remaining, src.amount, RESOURCE_SEND_MAX);
            if (amount < RESOURCE_SEND_MIN) continue;
            if (recentReverseSend(src.name, dest.name, resource)) continue;
            const cost = txCost(src.name, dest.name, amount);
            if (cost > amount * EMPIRE_FEE_MAX) continue;
            const srcRole = getColonyRole(src.name);
            const srcBonus = (srcRole === 'frontier' || srcRole === 'outpost') ? 1 : 0;
            const sendKind = (kind === 'resource' && siegeStagingSend(dest.name, resource)) ? 'siege' : kind;
            candidates.push({
                from: src.name,
                to: dest.name,
                resource,
                amount,
                kind: sendKind,
                score: scoreTransfer(dest.need, cost, bonus + srcBonus),
            });
        }

        candidates.sort((a, b) => b.score - a.score);
        for (const best of candidates) {
            if (!addTransfer(transfers, best)) continue;
            const srcEntry = exportable.find(e => e.name === best.from);
            if (srcEntry) srcEntry.amount -= best.amount;
            break;
        }
    }
}

let formsByBase = null;

function compressedFormsOf(base) {
    if (!formsByBase) {
        formsByBase = Object.create(null);
        const {buildEquivalenceMap} = require('termNetwork');
        const eq = buildEquivalenceMap();
        for (const product in eq) {
            const entries = eq[product];
            for (let i = 0; i < entries.length; i++) {
                const b = entries[i].base;
                if (!b) continue;
                let list = formsByBase[b];
                if (!list) list = formsByBase[b] = [];
                list.push({product, ratio: entries[i].ratio});
            }
        }
    }
    return formsByBase[base] || [];
}

function planUrgentTransfers(transfers, ledger, profiles) {
    for (const entry of ledger.urgent || []) {
        const destRoom = Game.rooms[entry.room];
        if (!destRoom?.terminal || !canUseTerminal(entry.room)) continue;
        const resource = entry.resource;
        if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) continue;

        const destFree = destRoom.terminal.store.getFreeCapacity(resource);
        const need = Math.min(entry.deficit, destFree, RESOURCE_SEND_MAX);
        const candidates = [];

        const consider = (sendResource, sendNeed) => {
            if (sendNeed < RESOURCE_SEND_MIN) return;
            const free = destRoom.terminal.store.getFreeCapacity(sendResource);
            if (free < RESOURCE_SEND_MIN) return;
            for (const profile of profiles) {
                if (profile.name === entry.room) continue;
                const room = Game.rooms[profile.name];
                if (!room?.terminal || !canUseTerminal(profile.name)) continue;
                if (balancePairBlocked(profile.name, entry.room, sendResource, destRoom)) continue;
                const available = getTerminalExportable(room, sendResource);
                if (available < RESOURCE_SEND_MIN) continue;
                const amount = Math.min(sendNeed, available, RESOURCE_SEND_MAX, free);
                if (amount < RESOURCE_SEND_MIN) continue;
                const cost = txCost(profile.name, entry.room, amount);
                if (cost > amount * EMPIRE_FEE_MAX) continue;
                candidates.push({
                    from: profile.name,
                    to: entry.room,
                    resource: sendResource,
                    amount,
                    kind: 'urgent',
                    score: scoreTransfer(entry.deficit, cost, sendResource === resource ? 2 : 1.5),
                });
            }
        };

        consider(resource, need);
        if (destRoom.factory && (BASE_MINERALS.includes(resource) || resource === RESOURCE_GHODIUM)) {
            const forms = compressedFormsOf(resource);
            for (let i = 0; i < forms.length; i++) {
                const barsNeeded = Math.ceil(entry.deficit / forms[i].ratio);
                consider(forms[i].product, barsNeeded);
            }
        }

        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
            if (addTransfer(transfers, c)) break;
        }
    }
}

function planBatteryTransfers(transfers, profiles) {
    for (const profile of profiles) {
        const destRoom = Game.rooms[profile.name];
        if (!destRoom?.terminal || !destRoom.factory || !canUseTerminal(profile.name)) continue;
        if (destRoom.memory.dangerousAttack || !FactoryControl.roomNeedsBatteryInbound(destRoom)) continue;
        if (isRoomCapacityPressured(destRoom) || batteryDestLock[profile.name] > Game.time) continue;
        // CRIT dests need raw energy now; unpack whatever batteries they already have.
        if (liquidGrade(destRoom) <= 0) continue;

        const need = FactoryControl.factoryBatteryInboundNeed(destRoom);
        const destFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_BATTERY);
        const targetNeed = Math.min(need, destFree);
        if (targetNeed < 50) continue;

        const candidates = [];
        for (const srcProfile of profiles) {
            if (srcProfile.name === profile.name) continue;
            const srcRoom = Game.rooms[srcProfile.name];
            if (!srcRoom?.terminal || !canUseTerminal(srcProfile.name) || srcRoom.memory.dangerousAttack) continue;

            const keep = getRoomResourceDemand(srcRoom, RESOURCE_BATTERY);
            const surplus = Math.min(
                srcRoom.terminal.store[RESOURCE_BATTERY] || 0,
                Math.max(0, warehouseAmount(srcRoom, RESOURCE_BATTERY) - keep)
            );
            if (surplus < 50) continue;

            const amount = FactoryControl.terminalBatterySendAmount(Math.min(surplus, targetNeed), destFree);
            if (amount < 50) continue;
            const cost = txCost(srcProfile.name, profile.name, amount);
            if (cost > amount * energyGov().feeCapFor('battery')) continue;
            if (balancePairBlocked(srcProfile.name, profile.name, RESOURCE_BATTERY, destRoom)) continue;

            const factoryBats = destRoom.factory?.store[RESOURCE_BATTERY] || 0;
            const terminalBats = destRoom.terminal.store[RESOURCE_BATTERY] || 0;
            const dist = Game.map.getRoomLinearDistance(srcProfile.name, profile.name) || 0;
            const score = ((cheapRawEnergy(destRoom) / FactoryControl.rawEnergyTarget(destRoom))
                + (need / FactoryControl.FACTORY_BATTERY_MAX)
                - (factoryBats / FactoryControl.FACTORY_BATTERY_MAX)
                - (keep ? terminalBats / keep : 0)) / (1 + dist);

            candidates.push({
                from: srcProfile.name,
                to: profile.name,
                resource: RESOURCE_BATTERY,
                amount,
                kind: 'battery',
                score,
            });
        }

        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
            if (addTransfer(transfers, c)) break;
        }
    }
}

function energyRoleBonus(srcRoom, destRoom) {
    const destRole = getColonyRole(destRoom);
    const srcRole = getColonyRole(srcRoom);
    let bonus = 0;
    if (isFunnelRoom(destRoom)) bonus += 5;
    else if (destRole === 'launch') bonus += 1.5;
    else if (destRole === 'frontier') bonus += 0.75;
    else if (destRole === 'outpost') bonus += 0.5;
    if (srcRole === 'launch') bonus -= 1;
    else if (srcRole === 'core') bonus += 0.5;
    return bonus;
}

function roomSpareIncome(room) {
    return (room && room.energyInfo && room.energyInfo.spareIncome) || 0;
}

/**
 * Ordinary donate: RCL8, liquid grade at the raw target, spare income, and
 * the donate latch (raw far enough above the target, or still inside the
 * exit band after an earlier send). Batteries do not count.
 */
function canDonateEnergy(room) {
    if (!room) return false;
    // A temple is an energy sink, never a donor.
    if (isTempleRoom(room)) return false;
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    // Climbing rooms keep spare energy for a second upgrader, not empire fills.
    if (rcl < 8) return false;
    const spend = liquidSpend(room);
    if (spend.grade < 2 || !spend.donate) return false;
    return roomSpareIncome(room) >= ENERGY_ACCRUAL_FLOOR;
}

/** Liquid surplus above 1.5× the raw target can feed a short room on flat income. */
function canDonateStockpile(room) {
    if (!room || room.memory.dangerousAttack) return false;
    if (isTempleRoom(room)) return false;
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    if (rcl < 8) return false;
    return liquidSpend(room).grade >= 3;
}

/** Pull balancing energy only when raw energy is under the operating target. */
function wantsBalanceEnergy(room) {
    if (!room) return false;
    return liquidSpend(room).want;
}

/**
 * Stockpile donors (liquid grade 3) are already past 1.5×. Ordinary donors
 * also need spare income and the donate latch. Ally donation still uses
 * canDonateEnergy / canDonateStockpile directly.
 */
function canBalanceDonate(room) {
    if (canDonateStockpile(room)) return true;
    return canDonateEnergy(room);
}

/** Extreme surplus always; ordinary surplus only for ally energy/battery at priority ≥ 0.9. */
function canAllyDonateEnergy(room, priority) {
    if (canDonateStockpile(room)) return true;
    if (!canDonateEnergy(room)) return false;
    return (priority || 0) >= ALLY_ENERGY_PRIORITY_MIN;
}

function empireEnergyHungry(profiles) {
    for (let i = 0; i < profiles.length; i++) {
        const room = Game.rooms[profiles[i].name];
        if (!room || !room.terminal) continue;
        if (liquidGrade(room) < 2) return true;
    }
    return false;
}

function energyInboundFloor(destRoom) {
    return liquidGrade(destRoom) <= 0 ? RESOURCE_SEND_MIN : ENERGY_INBOUND_MIN;
}

function energyGov() {
    return require('module.energyGovernor');
}

/**
 * One energy donor. Raw energy stops at 25%. Above ~17% (or when the dest is
 * already unpacking), a factory dest takes batteries the donor can spare.
 * Score prefers a short hop over a long one.
 */
function considerEnergyDonor(candidates, srcRoom, destRoom, desiredEnergy, minEnergy, opts) {
    const options = opts || {};
    const gov = energyGov();
    const srcName = srcRoom.name;
    const destName = destRoom.name;
    const dist = Game.map.getRoomLinearDistance(srcName, destName) || 0;
    const canUnpack = !!destRoom.factory;
    // A donor cannot ship below its own surplus floor. Cap the ask here so a
    // blocked donor does not win the slot over a room that can actually send.
    const spend = liquidSpend(srcRoom);
    const target = spend.target || 0;
    const floor = target + gov.balanceExit(target);
    const spare = Math.max(0, (spend.raw || 0) - floor);
    const donorCap = Math.min(desiredEnergy, spare);
    let energyAmount = 0;
    let energyCost = 0;
    let energyFee = null;
    if (donorCap > 0 && !balancePairBlocked(srcName, destName, RESOURCE_ENERGY, destRoom)) {
        energyAmount = terminalExportableEnergy(srcRoom.terminal, destName, donorCap);
        if (energyAmount >= minEnergy) {
            energyCost = txCost(srcName, destName, energyAmount);
            energyFee = energyCost / energyAmount;
        } else {
            energyAmount = 0;
        }
    }
    let batteryAmount = 0;
    let batteryCost = 0;
    let batteryFee = null;
    if (canUnpack && !balancePairBlocked(srcName, destName, RESOURCE_BATTERY, destRoom)) {
        const destBatFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_BATTERY) || 0;
        if (destBatFree >= BATTERY_SEND_MIN) {
            const keep = getRoomResourceDemand(srcRoom, RESOURCE_BATTERY);
            const surplus = Math.min(
                srcRoom.terminal.store[RESOURCE_BATTERY] || 0,
                Math.max(0, warehouseAmount(srcRoom, RESOURCE_BATTERY) - keep)
            );
            if (surplus >= BATTERY_SEND_MIN) {
                batteryAmount = FactoryControl.terminalBatterySendAmount(
                    Math.min(surplus, destBatFree), destBatFree);
                if (batteryAmount >= BATTERY_SEND_MIN) {
                    batteryCost = txCost(srcName, destName, batteryAmount);
                    batteryFee = batteryCost / batteryAmount;
                } else {
                    batteryAmount = 0;
                }
            }
        }
    }
    const choice = gov.chooseEnergyCargo({
        energyFee: energyFee,
        energyAmount: energyAmount,
        minEnergy: minEnergy,
        batteryFee: batteryFee,
        batteryAmount: batteryAmount,
        minBattery: BATTERY_SEND_MIN,
        canUnpack: canUnpack,
        forceBattery: !!options.forceBattery,
    });
    const role = options.roleTie || 0;
    if (choice === 'battery') {
        const delivered = batteryAmount * gov.batteryUnpackYield();
        candidates.push({
            from: srcName,
            to: destName,
            resource: RESOURCE_BATTERY,
            amount: batteryAmount,
            kind: options.kind || 'energy',
            funnel: !!options.funnel,
            score: gov.cargoScore(delivered, batteryCost, dist) * (1 + role * 0.02),
        });
    } else if (choice === 'energy') {
        candidates.push({
            from: srcName,
            to: destName,
            resource: RESOURCE_ENERGY,
            amount: energyAmount,
            kind: options.kind || 'energy',
            funnel: !!options.funnel,
            score: gov.cargoScore(energyAmount, energyCost, dist) * (1 + role * 0.02),
        });
    }
}

function empireHasFunnelSink() {
    const name = pickFunnelRoom();
    const room = name && Game.rooms[name];
    return !!(room && room.terminal);
}

/** One climbing room pulls empire spare until RCL 8. Paused while the governor is off.
 *  A room with no terminal yet is fed by module.preTerminal, not by this. */
function planFunnelEnergy(transfers, profiles) {
    try {
        if (!energyGov().discretionarySpendAllowed()) return;
    } catch (e) {
        return;
    }
    const destName = pickFunnelRoom();
    if (!destName) return;
    const destRoom = Game.rooms[destName];
    if (!destRoom || !destRoom.terminal || !canUseTerminal(destName)) return;
    if (destRoom.memory.dangerousAttack || isRoomCapacityPressured(destRoom)) return;

    const destTermFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
    const storage = destRoom.storage;
    const storageFree = storage ? storage.store.getFreeCapacity() : destTermFree;
    const energyRoom = destTermFree >= ENERGY_INBOUND_MIN && (!storage || storageFree >= ENERGY_SEND_MIN);
    const batteryRoom = !!(destRoom.factory
        && destRoom.terminal.store.getFreeCapacity(RESOURCE_BATTERY) >= BATTERY_SEND_MIN);
    if (!energyRoom && !batteryRoom) return;

    const desiredEnergy = energyRoom ? Math.min(
        RESOURCE_SEND_MAX * 2,
        destTermFree,
        storageFree
    ) : 0;

    const candidates = [];
    for (let i = 0; i < profiles.length; i++) {
        const srcName = profiles[i].name;
        if (srcName === destName) continue;
        const srcRoom = Game.rooms[srcName];
        if (!srcRoom || !srcRoom.terminal || !canUseTerminal(srcName)) continue;
        if (srcRoom.memory.dangerousAttack) continue;
        if (!canBalanceDonate(srcRoom)) continue;

        const srcRole = getColonyRole(srcRoom);
        const roleScore = srcRole === 'core' ? 3 : srcRole === 'frontier' ? 2 : srcRole === 'launch' ? 0 : 1;
        considerEnergyDonor(candidates, srcRoom, destRoom, desiredEnergy, ENERGY_SEND_MIN, {
            kind: 'energy',
            funnel: true,
            roleTie: roleScore,
        });
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates) {
        if (addTransfer(transfers, c)) break;
    }
}

function planSurplusEnergyToCores(transfers, profiles) {
    // Climbing rooms take empire spare first. Cores warehouse the rest.
    // Excess is raw energy above the donate exit, not battery-padded wealth.
    if (empireHasFunnelSink() || empireEnergyHungry(profiles)) return;
    const dests = [];
    for (let i = 0; i < profiles.length; i++) {
        const room = Game.rooms[profiles[i].name];
        if (!room?.terminal || !isCoreRoom(room) || !canUseTerminal(profiles[i].name)) continue;
        if (room.memory.dangerousAttack || isRoomCapacityPressured(room)) continue;
        const free = room.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        if (free < ENERGY_SEND_MIN) continue;
        dests.push({name: profiles[i].name, free, stock: cheapRawEnergy(room), spawn: !!room.powerSpawn});
    }
    if (!dests.length) return;

    for (let i = 0; i < profiles.length; i++) {
        const srcRoom = Game.rooms[profiles[i].name];
        if (!srcRoom?.terminal || !canUseTerminal(profiles[i].name)) continue;
        if (isCoreRoom(srcRoom) || srcRoom.memory.dangerousAttack) continue;
        const rcl = (srcRoom.controller && srcRoom.controller.level) || srcRoom.level || 0;
        if (rcl < 8) continue;
        if (!canBalanceDonate(srcRoom)) continue;
        const spend = liquidSpend(srcRoom);
        const floor = spend.target + energyGov().balanceExit(spend.target);
        const raw = spend.raw;
        if (raw <= floor + ENERGY_SEND_MIN) continue;
        const roomExcess = raw - floor;

        const srcName = profiles[i].name;
        dests.sort((a, b) => {
            if (b.spawn !== a.spawn) return b.spawn - a.spawn;
            const da = Game.map.getRoomLinearDistance(srcName, a.name) || 0;
            const db = Game.map.getRoomLinearDistance(srcName, b.name) || 0;
            if (da !== db) return da - db;
            return a.stock - b.stock;
        });
        let dest = null;
        for (let d = 0; d < dests.length; d++) {
            if (dests[d].name === srcName) continue;
            if (dests[d].free < ENERGY_SEND_MIN) continue;
            dest = dests[d];
            break;
        }
        if (!dest) continue;

        const desired = Math.min(roomExcess, dest.free, RESOURCE_SEND_MAX * 2);
        const picked = [];
        considerEnergyDonor(picked, srcRoom, Game.rooms[dest.name], desired, ENERGY_SEND_MIN, {
            kind: 'energy',
        });
        if (!picked[0] || !addTransfer(transfers, picked[0])) continue;
        if (picked[0].resource === RESOURCE_ENERGY) {
            dest.free -= picked[0].amount;
            dest.stock += picked[0].amount;
        } else {
            dest.stock += picked[0].amount * energyGov().batteryUnpackYield();
        }
    }
}

function planEnergyTransfers(transfers, profiles) {
    // One terminal.send per source per run. Reserve the donor after a plan so a
    // second dest is assigned a different room instead of a duplicate that never fires.
    const usedSources = Object.create(null);

    for (const profile of profiles) {
        const destRoom = Game.rooms[profile.name];
        if (!destRoom?.terminal || !canUseTerminal(profile.name)) continue;
        let funnelDest = isFunnelRoom(destRoom);
        if (funnelDest) {
            try {
                if (!energyGov().discretionarySpendAllowed()) funnelDest = false;
            } catch (e) {
                funnelDest = false;
            }
        }
        if (!funnelDest && !FactoryControl.needsBatteryUnpack(destRoom) && !wantsBalanceEnergy(destRoom)) continue;

        const destFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        const inboundFloor = energyInboundFloor(destRoom);
        if (destFree < inboundFloor) continue;

        const energyGap = Math.max(0, FactoryControl.rawEnergyTarget(destRoom) - cheapRawEnergy(destRoom));
        const minSend = destFree >= ENERGY_SEND_MIN ? ENERGY_SEND_MIN : inboundFloor;
        let desired = Math.min(RESOURCE_SEND_MAX * 2, destFree, Math.max(minSend, Math.floor(energyGap)));
        if (funnelDest) {
            const storageFree = destRoom.storage
                ? destRoom.storage.store.getFreeCapacity()
                : destFree;
            desired = Math.min(RESOURCE_SEND_MAX * 2, destFree, Math.max(minSend, storageFree));
        }
        const forceBattery = liquidGrade(destRoom) >= 1
            && !!destRoom.factory
            && FactoryControl.roomNeedsBatteryInbound(destRoom);

        const candidates = [];
        for (const srcProfile of profiles) {
            if (srcProfile.name === profile.name || usedSources[srcProfile.name]) continue;
            const srcRoom = Game.rooms[srcProfile.name];
            if (!srcRoom?.terminal || !canUseTerminal(srcProfile.name)) continue;
            if (srcRoom.memory.dangerousAttack) continue;
            if (!canBalanceDonate(srcRoom)) continue;
            considerEnergyDonor(candidates, srcRoom, destRoom, desired, minSend, {
                kind: 'energy',
                roleTie: energyRoleBonus(srcRoom, destRoom),
                forceBattery: forceBattery,
            });
        }

        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
            if (!addTransfer(transfers, c)) continue;
            usedSources[c.from] = true;
            break;
        }
    }
}

function plannedAllyResources(transfers) {
    const set = new Set();
    for (let i = 0; i < transfers.length; i++) {
        if (transfers[i].kind === 'ally') set.add(transfers[i].resource);
    }
    return set;
}

function plannedOutboundAmount(transfers, from, resource) {
    if (!transfers || !from || !resource) return 0;
    let n = 0;
    for (let i = 0; i < transfers.length; i++) {
        const t = transfers[i];
        if (t.from === from && t.resource === resource) n += t.amount || 0;
    }
    return n;
}

function positiveAmount(value, fallback) {
    return value > 0 ? value : fallback;
}

function isAllyDestSendable(roomName, username) {
    if (!roomName || typeof roomName !== 'string') return false;
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS.includes(roomName)) return false;
    const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[roomName] : null;
    if (!intel) return true;
    const owner = intel.owner || intel.user;
    if (!owner) return true;
    if (typeof HOSTILES !== 'undefined' && HOSTILES.includes(owner)) return false;
    if (owner === username || owner === MY_USERNAME) return true;
    return typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner);
}

function requestList(bucket) {
    return Array.isArray(bucket) ? bucket : [];
}

function requestExpired(entry) {
    return !!(entry && entry.timeout && entry.timeout < Game.time);
}

function requestWantsTerminal(entry) {
    return !entry || entry.terminal !== false;
}

let allyReqTick = -1;
let allyReqCache = null;
let allyNeedTick = -1;
let allyNeedCache = null;

function collectAllyTransferRequests() {
    if (allyReqTick === Game.time && allyReqCache) return allyReqCache;
    allyReqTick = Game.time;
    if (!global.LOAN_CHECK || !ALLY_HELP_REQUESTS) {
        allyReqCache = [];
        return allyReqCache;
    }

    const requests = [];
    for (const username in ALLY_HELP_REQUESTS) {
        if (username === MY_USERNAME || !FRIENDLIES.includes(username)) continue;
        const ally = ALLY_HELP_REQUESTS[username];
        const buckets = ally && ally.requests;
        if (!buckets) continue;

        const funnel = requestList(buckets.funnel);
        for (let i = 0; i < funnel.length; i++) {
            const entry = funnel[i];
            if (!entry || !entry.roomName || requestExpired(entry) || !requestWantsTerminal(entry)) continue;
            if (!isAllyDestSendable(entry.roomName, username)) continue;
            requests.push({
                username,
                resourceType: RESOURCE_ENERGY,
                amount: positiveAmount(entry.maxAmount, RESOURCE_SEND_MAX * 2),
                priority: 1,
                roomName: entry.roomName,
            });
        }

        const resource = requestList(buckets.resource);
        for (let i = 0; i < resource.length; i++) {
            const req = resource[i];
            if (!req || !req.roomName || !req.resourceType || requestExpired(req) || !requestWantsTerminal(req)) continue;
            if (req.resourceType === RESOURCE_OPS) continue;
            if (!isAllyDestSendable(req.roomName, username)) continue;
            requests.push({
                username,
                resourceType: req.resourceType,
                amount: positiveAmount(req.amount, RESOURCE_SEND_MAX),
                priority: req.priority > 0 ? req.priority : 0.5,
                roomName: req.roomName,
            });
        }
    }

    requests.sort((a, b) => b.priority - a.priority);
    allyReqCache = requests;
    return requests;
}

function allyNeedBag() {
    if (allyNeedTick === Game.time && allyNeedCache) return allyNeedCache;
    const bag = Object.create(null);
    const reqs = collectAllyTransferRequests();
    for (let i = 0; i < reqs.length; i++) {
        const r = reqs[i];
        if (!r || !r.resourceType) continue;
        if (r.amount > (bag[r.resourceType] || 0)) bag[r.resourceType] = r.amount;
    }
    allyNeedTick = Game.time;
    allyNeedCache = bag;
    return bag;
}

function allyNeedAmount(resource) {
    return allyNeedBag()[resource] || 0;
}

function allyNeedFingerprint() {
    const bag = allyNeedBag();
    const keys = Object.keys(bag);
    if (!keys.length) return '';
    keys.sort();
    let s = '';
    for (let i = 0; i < keys.length; i++) s += keys[i] + bag[keys[i]];
    return s;
}

let empireHungryTick = -1;
let empireHungryCache = false;

function empireEnergyHungryNow() {
    if (empireHungryTick === Game.time) return empireHungryCache;
    empireHungryTick = Game.time;
    empireHungryCache = false;
    const rooms = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < rooms.length; i++) {
        const room = Game.rooms[rooms[i]];
        if (!room || !room.terminal) continue;
        if (liquidGrade(room) < 2) {
            empireHungryCache = true;
            return true;
        }
    }
    return false;
}

/**
 * Stage storage → terminal for ally energy/battery only when a send would pass
 * donate gates (extreme surplus, or surplus + priority ≥ 0.9) and no owned
 * terminal room is below surplus.
 */
function shouldStageAllyEnergy(room, resource) {
    if (!room || (resource !== RESOURCE_ENERGY && resource !== RESOURCE_BATTERY)) return false;
    if (empireEnergyHungryNow()) return false;
    const extreme = canDonateStockpile(room);
    if (!extreme && !canDonateEnergy(room)) return false;
    const minSend = resource === RESOURCE_BATTERY ? BATTERY_SEND_MIN : ENERGY_SEND_MIN;
    const reqs = collectAllyTransferRequests();
    for (let i = 0; i < reqs.length; i++) {
        const r = reqs[i];
        if (!r || r.resourceType !== resource || r.amount < minSend) continue;
        if (extreme || (r.priority || 0) >= ALLY_ENERGY_PRIORITY_MIN) return true;
    }
    return false;
}

function planAllyTransfers(transfers, ledger, profiles) {
    const requests = collectAllyTransferRequests();
    if (!requests.length) return;

    const holdEnergy = empireEnergyHungry(profiles);
    const usedSources = Object.create(null);

    for (const request of requests) {
        const {username, resourceType, roomName, amount, priority} = request;
        if (holdEnergy && (resourceType === RESOURCE_ENERGY || resourceType === RESOURCE_BATTERY)) {
            try {
                require('module.grafana').noteAllyDecline(username, resourceType);
            } catch (e) { /* ignore */
            }
            continue;
        }
        const candidates = [];

        for (const profile of profiles) {
            if (usedSources[profile.name]) continue;
            const room = Game.rooms[profile.name];
            if (!room?.terminal || !canUseTerminal(profile.name) || room.memory.dangerousAttack) continue;

            if (resourceType === RESOURCE_ENERGY) {
                if (!canAllyDonateEnergy(room, priority)) continue;
                const already = plannedOutboundAmount(transfers, profile.name, RESOURCE_ENERGY);
                const sendAmount = terminalExportableEnergy(
                    room.terminal,
                    roomName,
                    Math.min(amount, RESOURCE_SEND_MAX * 2)) - already;
                if (sendAmount < ENERGY_SEND_MIN) continue;
                const cost = txCost(profile.name, roomName, sendAmount);
                if (cost > sendAmount * energyGov().feeCapFor('ally-energy')) continue;
                candidates.push({
                    from: profile.name,
                    to: roomName,
                    resource: RESOURCE_ENERGY,
                    amount: sendAmount,
                    kind: 'ally',
                    ally: username,
                    score: priority * sendAmount / (1 + cost),
                });
                continue;
            }

            if (resourceType === RESOURCE_BATTERY) {
                if (!canAllyDonateEnergy(room, priority)) continue;
                const available = getAllyExportable(room, resourceType, ledger)
                    - plannedOutboundAmount(transfers, profile.name, resourceType);
                const sendAmount = Math.min(available, RESOURCE_SEND_MAX, amount);
                if (sendAmount < BATTERY_SEND_MIN) continue;
                const cost = txCost(profile.name, roomName, sendAmount);
                if (cost > sendAmount * energyGov().feeCapFor('battery')) continue;
                candidates.push({
                    from: profile.name,
                    to: roomName,
                    resource: RESOURCE_BATTERY,
                    amount: sendAmount,
                    kind: 'ally',
                    ally: username,
                    score: priority * sendAmount / (1 + cost),
                });
                continue;
            }

            const available = getAllyExportable(room, resourceType, ledger)
                - plannedOutboundAmount(transfers, profile.name, resourceType);
            const sendAmount = Math.min(available, RESOURCE_SEND_MAX, amount);
            if (sendAmount < RESOURCE_SEND_MIN) continue;

            const cost = txCost(profile.name, roomName, sendAmount);
            if (cost > sendAmount * energyGov().feeCapFor('ally-mineral')) continue;
            candidates.push({
                from: profile.name,
                to: roomName,
                resource: resourceType,
                amount: sendAmount,
                kind: 'ally',
                ally: username,
                score: priority * sendAmount / (1 + cost),
            });
        }

        candidates.sort((a, b) => b.score - a.score);
        let accepted = false;
        for (const c of candidates) {
            if (!addTransfer(transfers, c)) continue;
            usedSources[c.from] = true;
            accepted = true;
            break;
        }
        if (!accepted) {
            try {
                require('module.grafana').noteAllyDecline(username, resourceType);
            } catch (e) { /* ignore */
            }
        }
    }
}

function listCoreWarehouses(profiles, resource) {
    const dests = [];
    for (const profile of profiles) {
        const room = Game.rooms[profile.name];
        if (!room?.terminal || !isCoreRoom(room)) continue;
        if (!canUseTerminal(profile.name) || isRoomCapacityPressured(room) || !warehouseHasRoom(room)) continue;
        const inbound = inboundOf(profile.name, resource);
        const destFree = room.terminal.store.getFreeCapacity(resource) - inbound;
        if (destFree < RESOURCE_SEND_MIN) continue;
        dests.push({name: profile.name, free: destFree});
    }
    return dests;
}

function pickNearestWarehouse(fromName, dests) {
    let best = null;
    let bestDist = Infinity;
    for (let i = 0; i < dests.length; i++) {
        const dest = dests[i];
        if (dest.name === fromName) continue;
        const dist = Game.map.getRoomLinearDistance(fromName, dest.name);
        if (dist < bestDist || (dist === bestDist && dest.free > (best ? best.free : 0))) {
            best = dest;
            bestDist = dist;
        }
    }
    return best;
}

function planHubConsolidation(transfers, ledger, profiles) {
    const {canEmpireSell} = require('termNetwork');
    const allyPlanned = plannedAllyResources(transfers);
    const fallbackHub = ledger.marketHub;

    for (const profile of profiles) {
        const room = Game.rooms[profile.name];
        if (!room?.terminal || !canUseTerminal(profile.name) || room.memory.dangerousAttack) continue;
        // Cores are the warehouse. Only frontier/launch/outpost dump into them.
        if (isCoreRoom(room)) continue;

        const evacuate = shouldEvacuateToHub(room);
        for (const resource of Object.keys(room.terminal.store)) {
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) continue;
            if (resource === RESOURCE_OPS) continue;
            if (allyPlanned.has(resource)) continue;
            if (!evacuate && !canEmpireSell(resource, ledger)) continue;

            const amount = getTerminalExportable(room, resource, evacuate);
            if (amount < RESOURCE_SEND_MIN) continue;

            const dests = listCoreWarehouses(profiles, resource);
            let dest = pickNearestWarehouse(profile.name, dests);
            if (!dest && fallbackHub && fallbackHub !== profile.name) {
                const hubRoom = Game.rooms[fallbackHub];
                if (hubRoom?.terminal && canUseTerminal(fallbackHub)
                    && !isRoomCapacityPressured(hubRoom) && warehouseHasRoom(hubRoom)) {
                    const hubFree = hubRoom.terminal.store.getFreeCapacity(resource);
                    if (hubFree >= RESOURCE_SEND_MIN) dest = {name: fallbackHub, free: hubFree};
                }
            }
            if (!dest) continue;
            if (balancePairBlocked(profile.name, dest.name, resource, Game.rooms[dest.name])) continue;

            const sendAmount = Math.min(amount, dest.free, evacuate ? PRESSURE_SEND_MAX : RESOURCE_SEND_MAX);
            const cost = txCost(profile.name, dest.name, sendAmount);
            if (cost > sendAmount * EMPIRE_FEE_MAX) continue;

            addTransfer(transfers, {
                from: profile.name,
                to: dest.name,
                resource,
                amount: sendAmount,
                kind: evacuate ? 'pressure' : 'hub',
                score: scoreTransfer(sendAmount, cost, evacuate ? 2 : 0.5),
            });
        }
    }
}

/**
 * Evacuate pressured rooms. Prefer dests that actually need the resource, then
 * the hub, then allies who requested it. Last-resort parking is only allowed
 * into rooms with lots of terminal AND storage headroom so we do not congest
 * random working terminals.
 *
 * Minerals first; if the terminal is energy-heavy, also plan energy dumps to rooms
 * that can still accept energy (prefer a low liquid grade). Never leave energy for
 * market fire-sales while an owned room has free terminal capacity.
 */
function planPressureTransfers(transfers, profiles) {
    const pressured = [];
    for (const profile of profiles) {
        const room = Game.rooms[profile.name];
        if (!room?.terminal || !canUseTerminal(profile.name)) continue;
        if (!isRoomCapacityPressured(room)) continue;
        pressured.push(profile.name);
    }
    if (!pressured.length) return;

    const allyRequests = collectAllyTransferRequests();

    for (const srcName of pressured) {
        const srcRoom = Game.rooms[srcName];
        if (!srcRoom?.terminal) continue;

        // Prefer non-energy dumps so energy stays available for send fees and empire use.
        const srcEnergy = srcRoom.terminal.store[RESOURCE_ENERGY] || 0;
        const energyStarved = srcEnergy < TERMINAL_ENERGY_BUFFER;
        const destFreeMin = energyStarved ? RESOURCE_SEND_MIN : PRESSURE_DEST_FREE_MIN;

        const resources = Object.keys(srcRoom.terminal.store)
            .filter(r => r !== RESOURCE_ENERGY && r !== RESOURCE_BATTERY && r !== RESOURCE_OPS)
            .sort((a, b) => (srcRoom.terminal.store[b] || 0) - (srcRoom.terminal.store[a] || 0));

        let planned = false;
        for (const resource of resources) {
            const amount = getTerminalExportable(srcRoom, resource, true);
            if (amount < RESOURCE_SEND_MIN) continue;

            const candidates = [];
            for (const profile of profiles) {
                if (profile.name === srcName) continue;
                const destRoom = Game.rooms[profile.name];
                if (!destRoom?.terminal || !canUseTerminal(profile.name)) continue;
                if (isRoomCapacityPressured(destRoom)) continue;
                if (warehouseFull(destRoom)) continue;

                if (balancePairBlocked(srcName, profile.name, resource, destRoom)) continue;

                const inbound = inboundOf(profile.name, resource);
                const destFree = destRoom.terminal.store.getFreeCapacity(resource) - inbound;
                if (destFree < destFreeMin) continue;

                const demand = getRoomResourceDemand(destRoom, resource);
                const effective = getRoomEffective(destRoom, resource);
                const underKeep = demand ? Math.max(0, demand - effective - inbound) : 0;
                const warehouse = (isCoreRoom(destRoom) || isHubRoom(destRoom)) && warehouseHasRoom(destRoom);
                // Demand and core warehouses always accept. Parking elsewhere requires unused
                // terminal/storage headroom so we don't stuff a working satellite.
                if (underKeep < RESOURCE_SEND_MIN && !warehouse && !destParkFree(destRoom, resource, inbound)) continue;

                let sendAmount = Math.min(amount, destFree, PRESSURE_SEND_MAX,
                    maxAffordableByEnergy(srcName, profile.name, srcEnergy));
                sendAmount = clampSendToEnergy(srcName, profile.name, resource, sendAmount, srcEnergy);
                if (sendAmount < RESOURCE_SEND_MIN) continue;
                const cost = txCost(srcName, profile.name, sendAmount);
                // Efficiency cap is for healthy rooms. Energy-starved overflow
                // spends whatever fee it can afford — 4.5k energy is enough
                // for a nearby dump if we don't insist on a 25k send.
                if (!energyStarved && cost > sendAmount * 0.35) continue;

                const bonus = underKeep ? 3 : warehouse ? 2 : 0;
                candidates.push({
                    from: srcName,
                    to: profile.name,
                    resource,
                    amount: sendAmount,
                    kind: 'pressure',
                    score: scoreTransfer(underKeep || destFree, cost, bonus) + sendAmount / 5000,
                });
            }

            // Allies who asked for this resource beat stuffing a random owned room.
            for (const req of allyRequests) {
                if (req.resourceType !== resource || req.roomName === srcName) continue;
                const destRoom = Game.rooms[req.roomName];
                if (destRoom) {
                    if (!destRoom.terminal || isRoomCapacityPressured(destRoom)) continue;
                    const destFree = destRoom.terminal.store.getFreeCapacity(resource);
                    if (destFree < RESOURCE_SEND_MIN) continue;
                }
                let sendAmount = Math.min(amount, req.amount || amount, PRESSURE_SEND_MAX,
                    maxAffordableByEnergy(srcName, req.roomName, srcEnergy));
                sendAmount = clampSendToEnergy(srcName, req.roomName, resource, sendAmount, srcEnergy);
                if (sendAmount < RESOURCE_SEND_MIN) continue;
                const cost = txCost(srcName, req.roomName, sendAmount);
                if (cost > sendAmount * ALLY_FEE_MAX) continue;
                candidates.push({
                    from: srcName,
                    to: req.roomName,
                    resource,
                    amount: sendAmount,
                    kind: 'pressure',
                    ally: req.username,
                    score: scoreTransfer(sendAmount, cost, 2.5) + sendAmount / 5000,
                });
            }

            candidates.sort((a, b) => b.score - a.score);
            let accepted = false;
            for (const c of candidates) {
                if (addTransfer(transfers, c)) {
                    accepted = true;
                    break;
                }
            }
            if (accepted) {
                planned = true;
                // One outbound pressure plan per source room is enough; only one send/tick executes.
                break;
            }
        }

        if (planned) continue;

        // Energy network dump only when liquid energy is at the operating target.
        // Never strip send-buffer energy from needy rooms.
        if (liquidGrade(srcRoom) < 2) continue;
        const storageE = srcRoom.storage ? (srcRoom.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const storageReserve = 25000;
        if (srcRoom.storage && storageE < storageReserve) continue;

        const inEnergy = srcRoom.terminal.store[RESOURCE_ENERGY] || 0;
        const energySurplus = Math.max(0, inEnergy - TERMINAL_ENERGY_BUFFER);
        if (energySurplus < ENERGY_SEND_MIN) continue;

        const energyCandidates = [];
        for (const profile of profiles) {
            if (profile.name === srcName) continue;
            const destRoom = Game.rooms[profile.name];
            if (!destRoom?.terminal || !canUseTerminal(profile.name)) continue;
            if (isRoomCapacityPressured(destRoom)) continue;
            if (warehouseFull(destRoom)) continue;
            // Only ship energy to rooms that actually need it — not free-space parking.
            if (liquidGrade(destRoom) >= 2) continue;
            if (balancePairBlocked(srcName, profile.name, RESOURCE_ENERGY, destRoom)) continue;

            const destFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
            const inboundFloor = energyInboundFloor(destRoom);
            if (destFree < inboundFloor) continue;

            const sendAmount = Math.min(energySurplus, destFree, PRESSURE_SEND_MAX);
            if (sendAmount < inboundFloor) continue;
            const cost = txCost(srcName, profile.name, sendAmount);
            const feeCap = liquidGrade(destRoom) <= 0
                ? energyGov().feeCapFor('pressure')
                : energyGov().feeCapFor('balance');
            if (cost > sendAmount * feeCap) continue;
            if (cost + sendAmount > inEnergy - 1000) continue;

            const hunger = liquidGrade(destRoom) <= 0 ? 4 : 3;
            energyCandidates.push({
                from: srcName,
                to: profile.name,
                resource: RESOURCE_ENERGY,
                amount: sendAmount,
                kind: 'pressure',
                score: hunger * 10000 + sendAmount / (1 + cost),
            });
        }

        energyCandidates.sort((a, b) => b.score - a.score);
        for (const c of energyCandidates) {
            if (addTransfer(transfers, c)) break;
        }
    }
}

/**
 * After an energy-starved pressured room frees a sliver of terminal space,
 * other rooms ship fee-energy in so the next dump can be larger.
 */
function planEnergyRescue(transfers, profiles) {
    for (const profile of profiles) {
        const destRoom = Game.rooms[profile.name];
        if (!destRoom?.terminal || !canUseTerminal(profile.name)) continue;
        if (!isRoomCapacityPressured(destRoom)) continue;

        const destEnergy = destRoom.terminal.store[RESOURCE_ENERGY] || 0;
        if (destEnergy >= TERMINAL_ENERGY_BUFFER) continue;
        const destFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        if (destFree < RESOURCE_SEND_MIN) continue;

        const need = Math.min(TERMINAL_ENERGY_BUFFER - destEnergy, destFree, PRESSURE_SEND_MAX);
        if (need < RESOURCE_SEND_MIN) continue;

        const candidates = [];
        for (const srcProfile of profiles) {
            if (srcProfile.name === profile.name) continue;
            const srcRoom = Game.rooms[srcProfile.name];
            if (!srcRoom?.terminal || !canUseTerminal(srcProfile.name)) continue;
            if (srcRoom.memory.dangerousAttack || liquidGrade(srcRoom) < 2) continue;

            const amount = terminalExportableEnergy(srcRoom.terminal, profile.name, need);
            if (amount < RESOURCE_SEND_MIN) continue;
            const cost = txCost(srcProfile.name, profile.name, amount);
            if (cost > amount * energyGov().feeCapFor('rescue')) continue;
            candidates.push({
                from: srcProfile.name,
                to: profile.name,
                resource: RESOURCE_ENERGY,
                amount,
                kind: 'urgent',
                emergency: true,
                score: scoreTransfer(need, cost, 4),
            });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
            if (addTransfer(transfers, c)) break;
        }
    }
}

// A room already holding this much liquid waits while a poorer room is asking.
const RESCUE_LIQUID_CAP = 20000;

function rescueLiquid(room) {
    const key = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const storage = room && room.storage && room.storage.store;
    const terminal = room && room.terminal && room.terminal.store;
    return ((storage && storage[key]) || 0) + ((terminal && terminal[key]) || 0);
}

/** Spawn bank under a quarter of capacity. Those rooms are stalled, not just latched. */
function rescueSpawnStall(room) {
    const cap = (room && room.energyCapacityAvailable) || 0;
    const avail = (room && room.energyAvailable) || 0;
    if (cap < 550) return 0;
    return avail * 4 < cap ? 1 : 0;
}

/** Lower sorts first. A stall is worth a small liquid bump, not a 20k jump. */
function recoveryRescueSortKey(liquid, stall) {
    const energy = liquid > 0 ? liquid : 0;
    return energy - (stall ? 2500 : 0);
}

function recoveryRescueSkipped(liquid, poorerOpen) {
    return !!(poorerOpen && liquid >= RESCUE_LIQUID_CAP);
}

/**
 * A room in named recovery asks for raw energy even when its terminal is
 * not capacity-pressured. Donors are rooms that are not themselves recovering.
 * One 5k fill does not clear the latch; the room keeps asking until the pile
 * reaches the exit. Poorer and stalled rooms are served first. A room already
 * at 20k does not take a send while a poorer room is still asking.
 */
function planRecoveryRescue(transfers, profiles) {
    let gov;
    try {
        gov = energyGov();
    } catch (e) {
        return;
    }
    if (!gov || !gov.roomInEnergyRecovery) return;
    const asks = [];
    let poorerOpen = false;
    for (let i = 0; i < profiles.length; i++) {
        const profile = profiles[i];
        const destRoom = Game.rooms[profile.name];
        if (!destRoom?.terminal || !canUseTerminal(profile.name)) continue;
        if (!gov.roomInEnergyRecovery(destRoom)) continue;
        const liquid = rescueLiquid(destRoom);
        const stall = rescueSpawnStall(destRoom);
        if (liquid < RESCUE_LIQUID_CAP) poorerOpen = true;
        asks.push({profile: profile, destRoom: destRoom, liquid: liquid, stall: stall});
    }
    if (!asks.length) return;
    asks.sort((a, b) => recoveryRescueSortKey(a.liquid, a.stall) - recoveryRescueSortKey(b.liquid, b.stall));
    // A terminal sends once. The poorest ask takes the donor; a later ask does not.
    const usedDonors = Object.create(null);
    for (let i = 0; i < asks.length; i++) {
        const ask = asks[i];
        if (recoveryRescueSkipped(ask.liquid, poorerOpen)) continue;
        const profile = ask.profile;
        const destRoom = ask.destRoom;
        const destFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        if (destFree < RESOURCE_SEND_MIN) continue;
        const need = Math.min(10000, destFree, PRESSURE_SEND_MAX);
        if (need < RESOURCE_SEND_MIN) continue;

        // need/(1+cost) tops out near the send size. The liquid gap has to
        // beat that, or a cheap hop to a 10k room outranks an empty one.
        const poverty = Math.max(0, RESCUE_LIQUID_CAP - Math.min(ask.liquid, RESCUE_LIQUID_CAP));
        const bonus = poverty * 20 + (ask.stall ? 5000 : 0);
        const candidates = [];
        for (let s = 0; s < profiles.length; s++) {
            const srcProfile = profiles[s];
            if (srcProfile.name === profile.name || usedDonors[srcProfile.name]) continue;
            const srcRoom = Game.rooms[srcProfile.name];
            if (!srcRoom?.terminal || !canUseTerminal(srcProfile.name)) continue;
            if (gov.roomInEnergyRecovery(srcRoom)) continue;
            if (srcRoom.memory.dangerousAttack || liquidGrade(srcRoom) < 2) continue;

            const amount = terminalExportableEnergy(srcRoom.terminal, profile.name, need);
            if (amount < RESOURCE_SEND_MIN) continue;
            const cost = txCost(srcProfile.name, profile.name, amount);
            if (cost > amount * gov.feeCapFor('rescue')) continue;
            candidates.push({
                from: srcProfile.name,
                to: profile.name,
                resource: RESOURCE_ENERGY,
                amount,
                kind: 'urgent',
                emergency: true,
                score: scoreTransfer(need, cost, bonus),
            });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
            if (!addTransfer(transfers, c)) continue;
            usedDonors[c.from] = 1;
            break;
        }
    }
}

/** True when the planner should sit out this tick. */
function planCpuOverBudget() {
    const cpu = typeof Game !== 'undefined' ? Game.cpu : null;
    if (!cpu || typeof cpu.getUsed !== 'function') return false;
    if (cpu.bucket < PLAN_BUCKET_FLOOR) return true;
    return cpu.getUsed() > cpu.limit * PLAN_CPU_FRACTION;
}

function restoreInbound(transfers) {
    resetInboundIndex();
    for (let i = 0; i < transfers.length; i++) {
        const t = transfers[i];
        if (!t || t.sentAt) continue;
        let bag = inboundIndex[t.to];
        if (!bag) bag = inboundIndex[t.to] = Object.create(null);
        bag[t.resource] = (bag[t.resource] || 0) + t.amount;
    }
}

function planTransfers(ledger, options = {}) {
    const out = options.out || {};
    out.done = true;
    const budget = options.budget;
    const resume = options.resume || {step: 0, i: 0, transfers: null, resources: null, energyTouched: null, delta: null};
    const yieldPlan = (step, i, transfers, extra) => {
        out.done = false;
        out.resume = Object.assign({step: step, i: i, transfers: transfers}, extra || {});
        return transfers;
    };

    if (planCpuOverBudget()) {
        if (resume.step > 0 && resume.transfers) {
            return yieldPlan(resume.step, resume.i || 0, resume.transfers, {
                resources: resume.resources,
                energyTouched: resume.energyTouched,
                delta: resume.delta,
            });
        }
        return [];
    }
    if (resume.step === 0) pruneEnergyFlow();
    const profiles = MY_ROOMS
        .map(name => Game.rooms[name])
        .filter(room => room && room.terminal)
        .map(room => ({name: room.name}));

    if (!profiles.length) return [];

    const changed = options.changedResources;
    const previous = options.previousTransfers;
    if (resume.step === 0 && previous && changed && changed.size === 0) {
        transferStats.reusedPlans++;
        const kept = previous.filter(t => !t.sentAt);
        restoreInbound(kept);
        return kept;
    }

    let resources = resume.resources;
    let energyTouched = resume.energyTouched;
    let delta = resume.delta;
    let transfers = resume.transfers;
    let step = resume.step || 0;
    let i0 = resume.i || 0;

    if (step === 0) {
        resources = terminalHeldResources();
        const compressed = compressedSet();
        resources.sort((a, b) => {
            const ac = compressed && compressed.has(a) && a !== RESOURCE_BATTERY ? 0 : 1;
            const bc = compressed && compressed.has(b) && b !== RESOURCE_BATTERY ? 0 : 1;
            return ac - bc;
        });

        energyTouched = !changed || !previous
            || changed.has(RESOURCE_ENERGY) || changed.has(RESOURCE_BATTERY);
        delta = !!(changed && previous && previous.length && changed.size);
        transfers = [];
        if (delta) {
            transferStats.deltaPlans++;
            for (let i = 0; i < previous.length; i++) {
                const t = previous[i];
                if (!t || t.sentAt) continue;
                if (changed.has(t.resource)) continue;
                transfers.push(t);
            }
            restoreInbound(transfers);
        } else {
            transferStats.fullPlans++;
            resetInboundIndex();
        }
        step = 1;
        i0 = 0;
        if (budget && budget()) {
            return yieldPlan(step, i0, transfers, {resources, energyTouched, delta});
        }
    }

    const extra = {resources, energyTouched, delta};

    if (energyTouched) {
        const energyFns = [
            () => planUrgentTransfers(transfers, ledger, profiles),
            () => planPressureTransfers(transfers, profiles),
            () => planEnergyRescue(transfers, profiles),
            () => planRecoveryRescue(transfers, profiles),
            () => planFunnelEnergy(transfers, profiles),
            () => planBatteryTransfers(transfers, profiles),
            () => planEnergyTransfers(transfers, profiles),
            () => planSurplusEnergyToCores(transfers, profiles),
        ];
        while (step >= 1 && step <= 8) {
            energyFns[step - 1]();
            step++;
            if (budget && budget()) return yieldPlan(step, 0, transfers, extra);
        }
    } else if (step <= 1) {
        if (!delta) {
            planUrgentTransfers(transfers, ledger, profiles);
        } else {
            const urgentChanged = (ledger.urgent || []).some(u => changed.has(u.resource));
            if (urgentChanged) planUrgentTransfers(transfers, ledger, profiles);
        }
        step = 9;
        if (budget && budget()) return yieldPlan(step, 0, transfers, extra);
    }

    if (step < 10) step = 10;
    if (step === 10) {
        for (let i = i0; i < resources.length; i++) {
            if (budget && budget()) return yieldPlan(10, i, transfers, extra);
            if (delta && !changed.has(resources[i])) continue;
            planResourceTransfers(transfers, resources[i], profiles);
        }
        step = 11;
        if (budget && budget()) return yieldPlan(11, 0, transfers, extra);
    }

    if (step === 11 && (energyTouched || !delta)) {
        planAllyTransfers(transfers, ledger, profiles);
        step = 12;
        if (budget && budget()) return yieldPlan(12, 0, transfers, extra);
    }
    if (step === 12 && (energyTouched || !delta)) {
        planHubConsolidation(transfers, ledger, profiles);
        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
            require('module.season').planThoriumTransfers(transfers, profiles);
        }
        step = 13;
    }

    if (energyTouched || !delta) {
        planTempleEnergyTransfers(transfers, profiles);
    }

    transfers.sort((a, b) => {
        const rank = (PRIORITY_RANK[a.kind] || 9) - (PRIORITY_RANK[b.kind] || 9);
        if (rank !== 0) return rank;
        return b.score - a.score;
    });

    return transfers;
}

const {isTempleRoom, TEMPLE_ENERGY_TARGET} = require('temple');

function isTempleTransferRoom(room) {
    return isTempleRoom(room);
}

function planTempleEnergyTransfers(transfers, profiles) {
    const usedSources = Object.create(null);
    for (let i = 0; i < profiles.length; i++) {
        const destName = profiles[i].name;
        const destRoom = Game.rooms[destName];
        if (!destRoom || !destRoom.terminal || !canUseTerminal(destName)) continue;
        if (!isTempleTransferRoom(destRoom)) continue;
        if (destRoom.memory && destRoom.memory.dangerousAttack) continue;
        if (isRoomCapacityPressured(destRoom)) continue;
        const destFree = destRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        if (destFree < ENERGY_SEND_MIN) continue;
        const inbound = inboundOf(destName, RESOURCE_ENERGY);
        const need = TEMPLE_ENERGY_TARGET - cheapRawEnergy(destRoom) - inbound;
        if (need < ENERGY_SEND_MIN) continue;
        const desired = Math.min(need, destFree, RESOURCE_SEND_MAX * 2);
        const candidates = [];
        for (let s = 0; s < profiles.length; s++) {
            const srcName = profiles[s].name;
            if (srcName === destName || usedSources[srcName]) continue;
            const srcRoom = Game.rooms[srcName];
            if (!srcRoom || !srcRoom.terminal || !canUseTerminal(srcName)) continue;
            if (srcRoom.memory && srcRoom.memory.dangerousAttack) continue;
            if (isTempleTransferRoom(srcRoom)) continue;
            if (!canBalanceDonate(srcRoom)) continue;
            // A donor that is itself rebuilding its bank does not feed a temple.
            if (energyGov().roomInEnergyRecovery(srcRoom)) continue;
            if (balancePairBlocked(srcName, destName, RESOURCE_ENERGY, destRoom)) continue;
            const already = plannedOutboundAmount(transfers, srcName, RESOURCE_ENERGY);
            const spare = energySpareAboveFloor(srcRoom).spare - already;
            if (spare < ENERGY_SEND_MIN) continue;
            // Inbound temple energy is sized by the donor's spare above its own
            // surplus floor, not by ordinary colony keep targets.
            const rawAmount = Math.min(desired, spare, srcRoom.terminal.store[RESOURCE_ENERGY] || 0);
            const amount = clampSendToEnergy(srcName, destName, RESOURCE_ENERGY, rawAmount, spare);
            if (amount < ENERGY_SEND_MIN) continue;
            const cost = txCost(srcName, destName, amount);
            if (cost > amount * energyGov().feeCapFor('balance')) continue;
            candidates.push({
                from: srcName,
                to: destName,
                resource: RESOURCE_ENERGY,
                amount: amount,
                kind: 'energy',
                temple: true,
                score: scoreTransfer(need, cost, 5),
            });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
            if (!addTransfer(transfers, c)) continue;
            usedSources[c.from] = true;
            break;
        }
    }
}

function recordTransferEnergyCost(terminal, resource, amount, destRoom) {
    const txCost = Game.market.calcTransactionCost(amount, terminal.room.name, destRoom);
    const payload = resource === RESOURCE_ENERGY ? amount : 0;
    const energyCost = payload + txCost;
    const rn = terminal.room.name;
    if (global.bumpEnergyExpense) {
        global.bumpEnergyExpense('terminal', rn, energyCost);
        // Payload arrives in an owned dest. Credit it so empire net is the fee.
        if (payload && destRoom && global.MY_ROOM_SET && global.MY_ROOM_SET.has(destRoom)) {
            global.bumpEnergyExpense('terminal', destRoom, -payload);
        }
    }
    const {recordSendCost} = require('termBudget');
    recordSendCost(energyCost);
    try {
        require('module.energyLedger').noteSendFee(terminal.room.name, txCost);
    } catch (e) { /* ledger optional */
    }
    return txCost;
}

function markTerminalsUsed(from, to, resource, kind) {
    noteOwnedFlow(from, to, resource);
    state.usedTerminals[from] = {tick: Game.time};
    // Every dest takes the 10-tick terminal cooldown. A battery send to an
    // energy-OK dest also paces later battery sends through batteryDestLock.
    state.usedTerminals[to] = {tick: Game.time + 10};
    if (resource === RESOURCE_BATTERY) {
        const dest = Game.rooms[to];
        if (dest && liquidGrade(dest) >= 2) batteryDestLock[to] = Game.time + BATTERY_DEST_LOCK;
    }
}

/**
 * Raw energy above the surplus floor (operating target + balance exit).
 * Negative when the room is already below that floor. Defensive about a
 * governor without balanceExit so the floor still applies at the bare
 * operating target instead of throwing.
 */
function energySpareAboveFloor(room) {
    const spend = liquidSpend(room) || {};
    const target = spend.target || 0;
    let exit = 0;
    try {
        const gov = energyGov();
        if (gov && typeof gov.balanceExit === 'function') exit = gov.balanceExit(target) || 0;
    } catch (e) { /* governor optional; bare target still floors */ }
    const floor = target + exit;
    if (isTempleTransferRoom(room)) {
        // Temple rooms are energy sinks, never energy donors. Their
        // export floor sits above every send, so executeTransfer
        // refuses every energy send from a temple terminal.
        return {spend, target, floor: (spend.raw || 0) + ENERGY_SEND_MIN, spare: -ENERGY_SEND_MIN};
    }
    return {spend, target, floor, spare: (spend.raw || 0) - floor};
}

function executeTransfer(terminal, transfer) {
    const {to, resource} = transfer;
    if (terminal.pos.roomName !== transfer.from) return false;
    if (!canUseTerminal(to)) return false;
    if (terminal.room.memory.dangerousAttack && transfer.kind !== 'urgent' && transfer.kind !== 'siege') return false;

    const destRoom = Game.rooms[to];
    // Ledger plans live ~50 ticks, so a reverse can already be queued when the
    // forward send lands. Drop it (any kind except a tagged emergency) and let
    // this terminal try its next transfer.
    if (transferReverseBlocked(transfer)) return false;
    const destFree = destRoom?.terminal
        ? destRoom.terminal.store.getFreeCapacity(resource)
        : transfer.amount;
    let amount = Math.min(transfer.amount, destFree, terminal.store[resource] || 0);
    const energy = terminal.store[RESOURCE_ENERGY] || 0;
    // Raw energy never leaves below the operating target plus the balance exit.
    // Amount and fee both come out of that spare, so stale, doubled, or latched
    // plans cannot drain a donor under its floor.
    let energyBudget = energy;
    if (resource === RESOURCE_ENERGY) {
        const spare = energySpareAboveFloor(terminal.room).spare;
        // Hard floor: an energy send that would leave raw energy below the
        // operating target plus the balance exit is refused outright, for
        // every planner, stale plan, rescue, and ally path. Amount and fee
        // both come out of spare via clampSendToEnergy below.
        if (spare < ENERGY_SEND_MIN) return false;
        energyBudget = Math.min(energy, spare);
    }
    amount = clampSendToEnergy(terminal.room.name, to, resource, amount, energyBudget);
    if (amount < minSendAmount(resource)) return false;
    if (resource === RESOURCE_ENERGY && amount < ENERGY_SEND_MIN) return false;

    const fee = Game.market.calcTransactionCost(amount, terminal.room.name, to);
    const energyCost = (resource === RESOURCE_ENERGY ? amount : 0) + fee;
    const {canAffordSend, mineralFeeAllowed} = require('termBudget');
    const emergency = transfer.kind === 'pressure' || transfer.kind === 'urgent' || transfer.kind === 'siege';
    if (!canAffordSend(energyCost, {emergency})) return false;
    const feeGated = resource !== RESOURCE_ENERGY && resource !== RESOURCE_BATTERY && resource !== RESOURCE_OPS
        && !emergency && !transfer.emergency;
    if (feeGated && !mineralFeeAllowed(energy, fee, {room: terminal.room})) return false;

    if (!termNodes.canSend(terminal.room.name, to)) return false;
    if (terminal.send(resource, amount, to) !== OK) return false;

    // One plan entry is one send. The ledger lives LEDGER_TTL (50) ticks and
    // terminals run every 25, so an unmarked entry fired again on the next
    // run and overshot the dest, which then exported the surplus onward.
    transfer.sentAt = Game.time;
    recordTransferEnergyCost(terminal, resource, amount, to);
    markTerminalsUsed(terminal.room.name, to, resource, transfer.kind);

    const label = transfer.funnel ? 'RCL funnel'
        : transfer.kind === 'pressure' ? (transfer.ally ? `Pressure relief (ally ${transfer.ally})` : 'Pressure relief')
        : transfer.kind === 'hub' ? 'Hub feed'
            : transfer.kind === 'siege' ? 'Siege boost'
            : transfer.kind === 'ally' ? `Ally ${transfer.ally}` : 'Balancing';
    const msg = `${label}: ${amount} ${resource} to ${roomLink(to)} from ${roomLink(terminal.room.name)}`;
    if (transfer.kind === 'ally' || transfer.ally) log.a(msg, 'Market: ');
    else if (transfer.kind === 'pressure' || transfer.kind === 'urgent' || transfer.kind === 'siege') log.w(msg, 'Market: ');
    else log.i(msg, 'Market: ');
    return true;
}

function executePlannedTransfers(terminal, options = {}) {
    if (!canUseTerminal(terminal.room.name)) return false;

    const transfers = state.ledger?.plannedTransfers || [];

    const allowedKinds = options.kinds;
    const myTransfers = transfers.filter(t => {
        if (t.from !== terminal.room.name) return false;
        if (t.sentAt) return false;
        if (allowedKinds && !allowedKinds.includes(t.kind)) return false;
        return true;
    });

    for (const transfer of myTransfers) {
        if (executeTransfer(terminal, transfer)) return true;
    }

    return false;
}

profiler.registerObject({planTransfers, executePlannedTransfers, executeTransfer}, 'TermTransfers');

module.exports = {
    planTransfers,
    planResourceTransfers,
    transferStats,
    resetTransferStats,
    executePlannedTransfers,
    executeTransfer,
    energySpareAboveFloor,
    getExportFloor,
    getTerminalExportable,
    getRoomLabNeeds,
    getRoomResourceDemand,
    getRoomEffective,
    canUseTerminal,
    markTerminalsUsed,
    recordTransferEnergyCost,
    isRoomCapacityPressured,
    collectAllyTransferRequests,
    allyNeedBag,
    allyNeedAmount,
    allyNeedFingerprint,
    shouldStageAllyEnergy,
    transferReverseBlocked,
    balancePairBlocked,
    recoveryRescueSortKey,
    recoveryRescueSkipped,
    RESCUE_LIQUID_CAP,
};
