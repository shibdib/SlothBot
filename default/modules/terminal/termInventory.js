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

// Cache module lookups: computeSellableAmount runs per terminal per
// resource per tick, and a bare require() on every call was a measurable
// part of the bucket drop. Loaders only cache on success.
let siegeReserveMod = null;
function getSiegeReserve() {
    if (siegeReserveMod) return siegeReserveMod;
    try {
        siegeReserveMod = require('siegeReserve');
    } catch (e) {
        return null;
    }
    return siegeReserveMod;
}

let reactionGovernorMod = null;
function getReactionGovernor() {
    if (reactionGovernorMod) return reactionGovernorMod;
    try {
        reactionGovernorMod = require('module.reactionGovernor');
    } catch (e) {
        return null;
    }
    return reactionGovernorMod;
}

// Keep in sync with PARK_STORAGE_FREE_MIN in termTransfers. A core or hub
// only counts as a warehouse while its storage has this much free space.
const PARK_STORAGE_FREE_MIN = 0.2;

// Empire-wide keep and supply numbers are the same for every terminal in a
// tick. Memo them per resource so N terminals do not re-walk every room.
// The lab pipeline is memoized per tick like the other empire-wide numbers.
let keepTick = -2;
let keepByRes = null;
let supplyTick = -2;
let supplyByRes = null;
let pipelineTick = -2;
let pipelineByRes = null;
let fallTick = -2;
let fallByKey = null;

function currentTick() {
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

let boostSetTick = -2;
let boostSetCache = null;
function cachedBoostSet() {
    if (typeof ALL_BOOSTS === 'undefined' || !ALL_BOOSTS) return null;
    const now = currentTick();
    if (!boostSetCache || boostSetTick !== now) {
        boostSetTick = now;
        boostSetCache = new Set(ALL_BOOSTS);
    }
    return boostSetCache;
}

let compressedSetTick = -2;
let compressedSetCache = null;
function cachedCompressedSet() {
    if (typeof COMPRESSED_COMMODITIES === 'undefined' || !COMPRESSED_COMMODITIES) return null;
    const now = currentTick();
    if (!compressedSetCache || compressedSetTick !== now) {
        compressedSetTick = now;
        compressedSetCache = new Set(COMPRESSED_COMMODITIES);
    }
    return compressedSetCache;
}

let empireWideTick = -2;
let empireWideByRes = null;

// Commodity, boost and base mineral keeps read only empire-wide state.
// Compressed commodities fall through to the per-terminal determineKeepAmount.
function isEmpireWideKeep(resource) {
    const now = currentTick();
    if (!empireWideByRes || empireWideTick !== now) {
        empireWideTick = now;
        empireWideByRes = Object.create(null);
    }
    if (empireWideByRes[resource] !== undefined) return empireWideByRes[resource];
    const compressed = cachedCompressedSet();
    const boosts = cachedBoostSet();
    let wide = false;
    if (ALL_COMMODITIES.includes(resource) && !(compressed && compressed.has(resource))) {
        wide = true;
    } else {
        wide = !!(boosts && boosts.has(resource)) || BASE_MINERALS.includes(resource);
    }
    empireWideByRes[resource] = wide;
    return wide;
}

Object.assign(TerminalControl.prototype, {

    // Loose G (and melt, while nukers are short) needed to fill empty nukers.
    nukerResourceKeep(resource) {
        try {
            const siege = getSiegeReserve();
            if (!siege) return 0;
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
        const now = currentTick();
        if (keepTick !== now || fallTick !== now) {
            keepTick = now;
            keepByRes = Object.create(null);
            fallTick = now;
            fallByKey = Object.create(null);
        }
        if (keepByRes[resource] !== undefined) return keepByRes[resource];
        const empireWide = isEmpireWideKeep(resource);
        let fallKey = null;
        if (!empireWide && this.room && this.room.name) {
            fallKey = this.room.name + '|' + resource;
            if (fallByKey[fallKey] !== undefined) return fallByKey[fallKey];
        }
        const keep = this.computeEmpireKeep(resource);
        if (empireWide) {
            keepByRes[resource] = keep;
        } else if (fallKey !== null) {
            fallByKey[fallKey] = keep;
        }
        return keep;
    },

    computeEmpireKeep(resource) {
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
                const gov = getReactionGovernor();
                if (gov && gov.isCombatResource(resource)) {
                    const combat = gov.combatSellKeep(resource) || 0;
                    if (combat > keep) keep = combat;
                }
                if (gov && gov.intermediateInDemand(resource)) {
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

    // Memoized per tick and per resource. Every terminal asks for the same
    // lab pipeline each tick. computeSellableAmount also skips this walk when
    // there is no headroom above the keep floor.
    empireLabPipelineReserve(resource) {
        const now = currentTick();
        if (pipelineTick !== now) {
            pipelineTick = now;
            pipelineByRes = Object.create(null);
        }
        if (pipelineByRes[resource] !== undefined) return pipelineByRes[resource];
        const reserve = this.computeLabPipeline(resource);
        pipelineByRes[resource] = reserve;
        return reserve;
    },

    empireEffectiveSupply(resource) {
        const now = currentTick();
        if (supplyTick !== now) {
            supplyTick = now;
            supplyByRes = Object.create(null);
        }
        if (supplyByRes[resource] !== undefined) return supplyByRes[resource];
        const total = getEffectiveSupply(resource);
        supplyByRes[resource] = total;
        return total;
    },

    computeLabPipeline(resource) {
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

    computeSellableAmount(terminal, resource) {
        const inTerminal = terminal.store[resource] || 0;
        if (!inTerminal) return 0;
        let feedReserve = 0;
        try {
            const siege = getSiegeReserve();
            // Empire stock below the finite feedstock reserve is not for sale.
            // feedstockReserve is tick-cached, so this is one lookup per resource.
            // Pass the reserve in so blockHealFeedSale does not look it up again.
            feedReserve = siege && typeof siege.feedstockReserve === 'function'
                ? (siege.feedstockReserve(resource) || 0)
                : 0;
            if (feedReserve > 0 && siege && siege.blockHealFeedSale(resource, feedReserve)) return 0;
            // Melt is a compressed commodity and would otherwise skip the
            // empire-keep path below. Do not sell G or melt while nukers are short.
            const g = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
            const melt = typeof RESOURCE_GHODIUM_MELT !== 'undefined' ? RESOURCE_GHODIUM_MELT : 'ghodium_melt';
            if ((resource === g || resource === melt)
                && siege && siege.nukerGhodiumMeltBlocked && siege.nukerGhodiumMeltBlocked()) {
                return 0;
            }
        } catch (e) { /* sale gate optional */
        }
        if (!empireCanSell(resource)) return 0;

        const compressed = cachedCompressedSet();
        if (compressed && compressed.has(resource)) {
            return compressedSellableUnits(resource, inTerminal);
        }

        const empireKeep = this.getEmpireKeepAmount(resource);
        const total = this.empireEffectiveSupply(resource);
        const keepFloor = Math.max(empireKeep, feedReserve);
        // No headroom above the floor means no surplus whatever the pipeline
        // needs, so skip the room and lab walk.
        const pipeline = total - keepFloor > 0 ? this.empireLabPipelineReserve(resource) : 0;
        const surplus = Math.max(0, total - keepFloor - pipeline);
        let sell = Math.min(inTerminal, surplus);
        // Do not list a launch room's working pile, a live reservation, or
        // the last batch of an intermediate an open T3 still needs.
        const boosts = cachedBoostSet();
        const isBoost = !!(boosts && boosts.has(resource));
        if (sell > 0 && (isCombatT3Boost(resource) || isBoost)) {
            try {
                const gov = getReactionGovernor();
                const combat = gov && gov.isCombatResource(resource);
                if (combat || (gov && gov.intermediateInDemand(resource))) {
                    const room = terminal.room;
                    let floor = getRoomKeepAmount(room, resource) || 0;
                    if (combat) {
                        const extra = combatExportFloor(room, resource) || 0;
                        if (extra > floor) floor = extra;
                    }
                    const have = warehouseAmount(room, resource) || 0;
                    sell = Math.min(sell, Math.max(0, have - floor));
                }
            } catch (e) { /* empire surplus stands */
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
        const boosts = cachedBoostSet();
        for (const resource of Object.keys(terminal.store)) {
            if (resource === RESOURCE_OPS) continue;
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) {
                if (!this.allowEnergySell(terminal)) continue;
                if (resource === RESOURCE_ENERGY && terminal.room.energyState < 3) continue;
            }
            if ((!SELL_BOOSTS || terminal.room.level < 8) && boosts && boosts.has(resource)) continue;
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
