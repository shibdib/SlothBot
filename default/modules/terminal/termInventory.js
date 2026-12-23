/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Keep amounts and sellable surplus calculations.

 */


const {getRoomKeepAmount, getPressureProtectAmount, warehouseAmount, isCombatT3Boost, combatExportFloor} = require('termKeep');
const {
    canEmpireSell: empireCanSell,
    getEffectiveSupply,
    getEmpireDemand,
    compressedSellableUnits,
} = require('termNetwork');


const TerminalControl = require('termClass');

// Per-tick cache of empire sellable surplus, keyed by resource (or room and
// resource for keep paths that depend on the room). One computation per
// resource per tick, shared by every terminal.
let surplusTick = -1;
let surplusByKey = null;

// Keep in sync with PARK_STORAGE_FREE_MIN in termTransfers. A core or hub
// only counts as a warehouse while its storage has this much free space.
const PARK_STORAGE_FREE_MIN = 0.2;

// Per-tick caches for the other empire-wide inputs to computeSellableAmount.
// Without these, empireCanSell and the reaction-governor checks ran once
// per terminal per resource per tick and multiplied CPU by the number of
// terminals (the PR613 rollback). empireSellSurplus above already memoizes
// keep, pipeline, feedstockReserve and supply as one number per resource.
let canSellTick = -1;
let canSellByRes = null;
let govTick = -1;
let govByRes = null;
let meltTick = -1;
let meltBlockedCache = false;
let roomFloorTick = -1;
let roomFloorByKey = null;

function canSellCached(resource) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (canSellTick !== now || !canSellByRes) {
        canSellTick = now;
        canSellByRes = Object.create(null);
    }
    if (resource in canSellByRes) return canSellByRes[resource];
    let ok = false;
    try { ok = !!empireCanSell(resource); } catch (e) { ok = false; }
    canSellByRes[resource] = ok;
    return ok;
}

function meltBlockedCached() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (meltTick !== now) {
        meltTick = now;
        meltBlockedCache = false;
        try {
            const siege = require('siegeReserve');
            meltBlockedCache = !!(siege.nukerGhodiumMeltBlocked && siege.nukerGhodiumMeltBlocked());
        } catch (e) {
            meltBlockedCache = false;
        }
    }
    return meltBlockedCache;
}

function govInfoCached(resource) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (govTick !== now || !govByRes) {
        govTick = now;
        govByRes = Object.create(null);
    }
    if (resource in govByRes) return govByRes[resource];
    let info = null;
    try {
        const gov = require('module.reactionGovernor');
        info = {
            combat: !!gov.isCombatResource(resource),
            intermediate: !!gov.intermediateInDemand(resource),
        };
    } catch (e) {
        info = null;
    }
    govByRes[resource] = info;
    return info;
}

function roomFloorCached(room, resource, combat) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (roomFloorTick !== now || !roomFloorByKey) {
        roomFloorTick = now;
        roomFloorByKey = Object.create(null);
    }
    const key = ((room && room.name) || '') + '|' + resource + '|' + (combat ? 1 : 0);
    if (key in roomFloorByKey) return roomFloorByKey[key];
    let floor = getRoomKeepAmount(room, resource) || 0;
    if (combat) {
        const extra = combatExportFloor(room, resource) || 0;
        if (extra > floor) floor = extra;
    }
    roomFloorByKey[key] = floor;
    return floor;
}

Object.assign(TerminalControl.prototype, {

    // Loose G (and melt, while nukers are short) needed to fill empty nukers.
    nukerResourceKeep(resource) {
        try {
            const siege = require('siegeReserve');
            const g = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
            const melt = typeof RESOURCE_GHODIUM_MELT !== 'undefined' ? RESOURCE_GHODIUM_MELT : 'ghodium_melt';
            if (resource !== g && resource !== melt) return 0;
            const state = siege.nukerGhodiumState ? siege.nukerGhodiumState() : null;
            const unfilled = (state && state.unfilled) || 0;
            if (!(unfilled > 0)) return 0;
            if (resource === g) return unfilled;
            if (siege.nukerGhodiumMeltBlocked && siege.nukerGhodiumMeltBlocked()) return Infinity;
            return 0;
        } catch (e) {
            return 0;
        }
    },

    sumRoomKeepAmount(resource) {
        let total = 0;
        for (const name of MY_ROOMS) {
            const room = Game.rooms[name];
            if (room) total += getRoomKeepAmount(room, resource);
        }
        return total;
    },

    getEmpireKeepAmount(resource) {
        // Take the highest applicable floor. A low ledger demand must not
        // wipe out combat, lab, or nuker reserves.
        let keep = this.nukerResourceKeep(resource) || 0;
        const ledgerDemand = getEmpireDemand(resource) || 0;
        if (ledgerDemand > keep) keep = ledgerDemand;

        if (ALL_COMMODITIES.includes(resource) && !COMPRESSED_COMMODITIES.includes(resource)) {
            let need = 0;
            for (const name of MY_ROOMS) {
                const room = Game.rooms[name];
                if (!room) continue;
                if (room.memory.neededCommodity === resource) need += REACTION_AMOUNT;
                if (room.memory.commodityProduction) {
                    const comm = COMMODITIES[room.memory.commodityProduction];
                    if (comm && comm.components && comm.components[resource]) need += REACTION_AMOUNT;
                }
            }
            return Math.max(keep, need);
        }
        if (ALL_BOOSTS.includes(resource)) {
            // Combat T3 sells above the empire setpoint (plus live
            // reservations), not above 50k–100k times every launch room.
            // Precursors of an open T3 stay unsold until that gap is covered.
            try {
                const gov = require('module.reactionGovernor');
                if (gov.isCombatResource(resource)) {
                    const combat = gov.combatSellKeep(resource) || 0;
                    if (combat > keep) keep = combat;
                }
                if (gov.intermediateInDemand(resource)) {
                    const reserve = gov.intermediateReserve(resource) || 0;
                    if (reserve > keep) keep = reserve;
                }
            } catch (e) { /* sum the room keeps */
            }
            return Math.max(keep, this.sumRoomKeepAmount(resource));
        }
        if (BASE_MINERALS.includes(resource)) {
            return Math.max(keep, this.sumRoomKeepAmount(resource));
        }
        return Math.max(keep, this.determineKeepAmount(resource) || 0);
    },

    empireLabPipelineReserve(resource) {
        let reserve = 0;
        for (const name of MY_ROOMS) {
            const room = Game.rooms[name];
            if (!room) continue;
            if (room.memory.producingBoost === resource) {
                reserve += Math.max(0, BOOST_AMOUNT(room, resource) - warehouseAmount(room, resource));
            }
            for (const lab of room.labs || []) {
                if (lab.memory?.itemNeeded === resource) {
                    reserve += Math.max(0, REACTION_AMOUNT - (lab.store[resource] || 0));
                }
                if (lab.memory?.neededBoost === resource) {
                    const amt = lab.memory.amount || BOOST_AMOUNT(room, resource);
                    reserve += Math.max(0, amt - (lab.store[resource] || 0));
                }
            }
        }
        return reserve;
    },

    /**
     * Empire sellable surplus for one resource. The expensive part (can-sell,
     * feedstock gate, keep floor, supply) is computed once per resource per
     * tick in empireSellBase and shared by every terminal. The lab pipeline
     * reserve is subtracted live, and only when that base is sellable.
     * Zero when unsellable or under 100.
     */
    empireSellSurplus(resource) {
        const base = this.empireSellBase(resource);
        if (base < 100) return 0;
        const surplus = base - (this.empireLabPipelineReserve(resource) || 0);
        return surplus < 100 ? 0 : surplus;
    },

    /**
     * Empire supply above the keep and feedstock floors, before the lab
     * pipeline reserve. Memoized per tick. Zero when under 100.
     */
    empireSellBase(resource) {
        const now = Game.time;
        const roomScoped = !(ALL_COMMODITIES.includes(resource)
            || ALL_BOOSTS.includes(resource)
            || BASE_MINERALS.includes(resource));
        if (surplusTick !== now || !surplusByKey) {
            surplusTick = now;
            surplusByKey = Object.create(null);
        }
        const key = roomScoped ? this.room.name + '|' + resource : resource;
        if (key in surplusByKey) return surplusByKey[key];

        let surplus = 0;
        if (canSellCached(resource)) {
            let feedReserve = 0;
            let blocked = false;
            try {
                const siege = require('siegeReserve');
                // Empire stock below the finite feedstock reserve is not for
                // sale. Memoized per tick inside siegeReserve, and this whole
                // result is cached per resource, so it runs once per tick.
                if (typeof siege.blockHealFeedSale === 'function') {
                    blocked = !!siege.blockHealFeedSale(resource);
                }
                if (!blocked && typeof siege.feedstockReserve === 'function') {
                    feedReserve = siege.feedstockReserve(resource) || 0;
                }
            } catch (e) { /* feedstock floor optional */
            }
            if (!blocked) {
                const empireKeep = this.getEmpireKeepAmount(resource);
                const total = getEffectiveSupply(resource);
                const keepFloor = Math.max(empireKeep, feedReserve);
                surplus = Math.max(0, total - keepFloor);
            }
        }
        // Cache the zero as well: every terminal must share both the
        // expensive calculation and the below-minimum result for this tick.
        if (surplus < 100) {
            surplusByKey[key] = 0;
            return 0;
        }
        surplusByKey[key] = surplus;
        return surplus;
    },

    computeSellableAmount(terminal, resource) {
        const inTerminal = terminal.store[resource] || 0;
        if (!inTerminal) return 0;
        // Melt is a compressed commodity and would otherwise skip the
        // empire-keep path below. Do not sell G or melt while nukers are short.
        // Only G/melt consult the gate, evaluated once per tick.
        const g = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
        const melt = typeof RESOURCE_GHODIUM_MELT !== 'undefined' ? RESOURCE_GHODIUM_MELT : 'ghodium_melt';
        if ((resource === g || resource === melt) && meltBlockedCached()) return 0;

        if (COMPRESSED_COMMODITIES.includes(resource)) {
            if (!canSellCached(resource)) return 0;
            return compressedSellableUnits(resource, inTerminal);
        }

        // empireSellSurplus is memoized once per resource per tick and
        // returns 0 when empireCanSell is false, so no per-terminal
        // empireCanSell / keep / pipeline / supply walk happens here.

        const surplus = this.empireSellSurplus(resource);
        if (surplus < 100) return 0;
        let sell = Math.min(inTerminal, surplus);
        // Do not list a launch room's working pile, a live reservation, or
        // the last batch of an intermediate an open T3 still needs.
        const isBoost = typeof ALL_BOOSTS !== 'undefined' && ALL_BOOSTS.includes(resource);
        if (sell > 0 && (isCombatT3Boost(resource) || isBoost)) {
            const gov = govInfoCached(resource);
            if (gov && (gov.combat || gov.intermediate)) {
                const room = terminal.room;
                const floor = roomFloorCached(room, resource, gov.combat);
                const have = warehouseAmount(room, resource) || 0;
                sell = Math.min(sell, Math.max(0, have - floor));
            }
        }
        return sell;
    },

    /**
     * True when this terminal holds at least one stack we would actually list or deal.
     * Used to skip keep-fill sends so surplus stays put for the market.
     */
    hasSellableSurplus(terminal) {
        if (!terminal) return false;
        for (const resource of Object.keys(terminal.store)) {
            if (resource === RESOURCE_OPS) continue;
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) {
                if (!this.allowEnergySell(terminal)) continue;
                if (resource === RESOURCE_ENERGY && terminal.room.energyState < 3) continue;
            }
            if ((!SELL_BOOSTS || terminal.room.level < 8) && ALL_BOOSTS.includes(resource)) continue;
            if (this.computeSellableAmount(terminal, resource) >= 100) return true;
        }
        return false;
    },

    /**
     * Amount safe to dump when storage/terminal are under capacity pressure.
     * Room surplus still prefers shedding a stuffed local pile, but the dump
     * is capped by computeSellableAmount so we never fire-sale below the
     * empire reserve for boost production, nukers, or labs.
     */
    computePressureDumpAmount(terminal, resource) {
        const inTerminal = terminal.store[resource] || 0;
        if (!inTerminal) return 0;

        const protect = getPressureProtectAmount(terminal.room, resource);
        if (!isFinite(protect)) return 0;

        const roomTotal = warehouseAmount(terminal.room, resource) || 0;
        const roomSurplus = Math.max(0, roomTotal - protect);
        if (roomSurplus < 100) return 0;
        const outsideTerminal = Math.max(0, roomTotal - inTerminal);
        const terminalFloor = Math.max(0, protect - outsideTerminal);
        const dump = Math.max(0, Math.min(inTerminal - terminalFloor, roomSurplus, inTerminal));
        if (dump < 100) return 0;
        return Math.min(dump, this.computeSellableAmount(terminal, resource));
    },

    /**
     * Bulk overstock only. Storage is the primary warehouse; terminal is a distribution
     * buffer. Terminal-only congestion with free storage is a labTech rebalance
     * (terminal → storage), not an empire pressure dump / fire-sale.
     */
    isCapacityPressured(room) {
        if (!room) return false;
        const storage = room.storage;
        if (storage) {
            return storage.store.getFreeCapacity() < STORAGE_CAPACITY * 0.1;
        }
        // No storage: terminal is the only bulk store.
        const terminal = room.terminal;
        if (!terminal) return false;
        return terminal.store.getFreeCapacity() < TERMINAL_CAPACITY * 0.15;
    },

    /**
     * Mirrors termTransfers.warehouseHasRoom (duplicated to avoid a circular
     * require). True when there is no storage, or storage has real headroom.
     * A full core or hub is not a warehouse for pressure/hub sends.
     */
    warehouseHasRoom(room) {
        if (!room) return false;
        const storage = room.storage;
        if (!storage) return true;
        return storage.store.getFreeCapacity() >= STORAGE_CAPACITY * PARK_STORAGE_FREE_MIN;
    },

    /**
     * Used fraction of the warehouse pile. Storage when it exists, otherwise
     * the terminal. A full terminal with free storage is a labTech move, not
     * a market discount.
     */
    storeFullness(room) {
        if (!room) return 0;
        const storage = room.storage;
        const pile = storage || room.terminal;
        if (!pile || !pile.store) return 0;
        const cap = storage
            ? (typeof STORAGE_CAPACITY === 'number' ? STORAGE_CAPACITY : pile.store.getCapacity())
            : (typeof TERMINAL_CAPACITY === 'number' ? TERMINAL_CAPACITY : pile.store.getCapacity());
        const used = pile.store.getUsedCapacity() || 0;
        if (!(cap > 0)) return 0;
        return Math.min(1, used / cap);
    },

    /**
     * Listing and fire-sale inputs for one room.
     * pressureLine matches isCapacityPressured (used > 90% with storage,
     * used > 85% when the terminal is the only pile).
     */
    sellMarketContext(room) {
        const hasStorage = !!(room && room.storage);
        return {
            pressure: !!(room && this.isCapacityPressured(room)),
            fullness: this.storeFullness(room),
            pressureLine: hasStorage ? 0.9 : 0.85,
        };
    },

    /**
     * True when another owned room can accept energy (free terminal space, not pressured).
     * Market energy dumps must never run while this is true.
     */
    empireCanReceiveEnergy(excludeRoomName, minFree = 100) {
        return !!_.find(MY_ROOMS, name => {
            if (name === excludeRoomName) return false;
            const room = Game.rooms[name];
            if (!room?.terminal || !room.controller || room.controller.level < 6) return false;
            if (this.isCapacityPressured(room)) return false;
            return room.terminal.store.getFreeCapacity(RESOURCE_ENERGY) >= minFree;
        });
    },

    canEmpireSell(resource) {
        return empireCanSell(resource);
    }, canSellSurplusEnergy(terminal) {
        if (terminal.room.level < 8 || terminal.room.energyState < 3) return false;
        if (terminal.store[RESOURCE_ENERGY] < TERMINAL_ENERGY_BUFFER + 5000) return false;
        if (this.empireCanReceiveEnergy(terminal.room.name)) return false;
        return !_.find(MY_ROOMS, r => {
            const room = Game.rooms[r];
            return room && room.terminal && room.energyState < 2;
        });
    }, allowEnergySell(terminal) {
        // Never market-sell energy while any owned room can still take it.
        if (this.empireCanReceiveEnergy(terminal.room.name)) return false;

        if (this.isCapacityPressured(terminal.room)
            && (terminal.store[RESOURCE_ENERGY] || 0) > TERMINAL_ENERGY_BUFFER + 10000) {
            return true;
        }
        if (SELL_ENERGY) {
            return terminal.room.level >= 8 && terminal.room.energyState >= 2
                && !_.find(MY_ROOMS, r => {
                    const room = Game.rooms[r];
                    return room && room.terminal && !room.energyState;
                });
        }
        return this.canSellSurplusEnergy(terminal);
    }, determineKeepAmount(resource) {
        return getRoomKeepAmount(this.room, resource);
    }

});

module.exports.getRoomKeepAmount = getRoomKeepAmount;
