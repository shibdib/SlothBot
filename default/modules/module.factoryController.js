/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */
const profiler = require("tools.profiler");
const {empireOpsPaused} = require('hcReadiness');
const {energyTarget: colonyEnergyTarget, rawEnergyTarget: colonyRawEnergyTarget} = require('module.colonyProfile');
const {roomCanBurnSurplus, usableEnergyState: roomUsableEnergyState, roomWantsNukerEnergy} = require('spawnFlow');
const {compressedSet, warehouseAmount} = require('termKeep');
const {listedSellPrice, batchMargin, commodityChain, bestChainTier, factoryConsumesReserved, markChainReagents} = require('module.reactionPlan');
let tickTracker = {};
let cooldownTracker = {};

const FACTORY_MIN_FREE_SPACE = 50000;
const BATTERY_FEED_STOCK = 300;
const FACTORY_BATTERY_MAX = 2500;
const TERMINAL_BATTERY_SEND_MAX = 2000;
const PACK_START_MULT = 1.5;
const PACK_ALWAYS_MULT = 2.0;
const UNPACK_MULT = 0.8;
// One sellable pile of a higher tier. Small on purpose: the price check can
// be wrong, and 1k is enough to list without filling storage.
const FACTORY_STEP_CAP = 1000;

let stepConsumers = null;

let unpackMineralLookup = null;

function stepConsumerIndex() {
    if (stepConsumers) return stepConsumers;
    stepConsumers = Object.create(null);
    if (typeof COMMODITIES === 'undefined') return stepConsumers;
    for (const name in COMMODITIES) {
        const def = COMMODITIES[name];
        if (!def || !def.components) continue;
        for (const component in def.components) {
            if (typeof RESOURCE_ENERGY !== 'undefined' && component === RESOURCE_ENERGY) continue;
            const list = stepConsumers[component] || (stepConsumers[component] = []);
            list.push(name);
        }
    }
    return stepConsumers;
}

function isFactoryStepProduct(resource) {
    if (!resource) return false;
    if (typeof RESOURCE_ENERGY !== 'undefined' && resource === RESOURCE_ENERGY) return false;
    if (typeof RESOURCE_BATTERY !== 'undefined' && resource === RESOURCE_BATTERY) return false;
    if (typeof RESOURCE_GHODIUM !== 'undefined' && resource === RESOURCE_GHODIUM) return false;
    if (typeof BASE_MINERALS !== 'undefined' && BASE_MINERALS.includes(resource)) return false;
    if (isCompressedCommodity(resource)) return false;
    return !!(typeof COMMODITIES !== 'undefined' && COMMODITIES[resource]);
}

function batchStocked(room, def) {
    const components = def && def.components;
    if (!components) return false;
    for (const component in components) {
        if ((memoWarehouseAmount(room, component) || 0) < components[component]) return false;
    }
    return true;
}

// Same cached ask the desk uses when the room has space (mean + half a
// standard deviation). 0 means unknown — the empty-history placeholder 1
// is not a price, or an empty cache looks profitable. This does not call
// the market. History is filled by the desk on its own cadence.
function cachedFair(resource) {
    if (!resource || typeof MARKET_HISTORY === 'undefined' || !MARKET_HISTORY) return 0;
    const row = MARKET_HISTORY[resource];
    return listedSellPrice(row && row.data);
}

function operateFactoryPower() {
    let raw = null;
    if (typeof POWER_INFO !== 'undefined' && typeof PWR_OPERATE_FACTORY !== 'undefined') {
        raw = POWER_INFO[PWR_OPERATE_FACTORY];
    }
    return {
        ops: raw && raw.ops > 0 ? raw.ops : 100,
        duration: raw && raw.duration > 0 ? raw.duration : 1000,
        opsResource: typeof RESOURCE_OPS !== 'undefined' ? RESOURCE_OPS : 'ops',
    };
}

function unpackMineralSet() {
    if (!unpackMineralLookup) {
        unpackMineralLookup = new Set([...(typeof BASE_MINERALS !== 'undefined' ? BASE_MINERALS : []), RESOURCE_GHODIUM]);
    }
    return unpackMineralLookup;
}

function isUnpackMineral(resource) {
    return unpackMineralSet().has(resource);
}

function isCompressedCommodity(resource) {
    const set = compressedSet();
    return !!(set && set.has(resource));
}

function unpackMinerals() {
    return [...BASE_MINERALS, RESOURCE_GHODIUM];
}

function productionCap(resource) {
    return isUnpackMineral(resource) ? REACTION_AMOUNT : DUMP_AMOUNT * 0.9;
}

function compressInputStart() {
    return REACTION_AMOUNT * 1.1;
}

function warehouseMineral(room, resource) {
    let n = 0;
    if (room.storage) n += room.storage.store[resource] || 0;
    if (room.terminal) n += room.terminal.store[resource] || 0;
    return n;
}

function compressionInputStock(room, resource) {
    let n = warehouseMineral(room, resource);
    if (room.factory) n += room.factory.store[resource] || 0;
    return n;
}

// Per-tick memo for warehouseAmount(). Keyed by room name, then resource.
// Dropped whenever Game.time changes, so values never carry across ticks.
let warehouseMemoTick = -1;
let warehouseMemo = null;

function memoWarehouseAmount(room, resource) {
    const now = Game.time;
    if (!warehouseMemo || warehouseMemoTick !== now) {
        warehouseMemoTick = now;
        warehouseMemo = Object.create(null);
    }
    let byResource = warehouseMemo[room.name];
    if (!byResource) byResource = warehouseMemo[room.name] = Object.create(null);
    if (resource in byResource) return byResource[resource];
    const value = warehouseAmount(room, resource);
    byResource[resource] = value;
    return value;
}

let reserveTick = -2;
let reserveSet = null;
let reserveKey = '';

// Minerals and intermediates a live cook, an assigned plan, or a fresh
// boost hold still consumes. Bars and commodity recipes skip these until
// the demand is gone, then the same room picks the recipe up again.
function reservedInputSet() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (reserveSet && reserveTick === now) return reserveSet;
    reserveTick = now;
    const set = Object.create(null);
    const components = typeof BOOST_COMPONENTS !== 'undefined' ? BOOST_COMPONENTS : null;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    if (components) {
        for (let i = 0; i < names.length; i++) {
            const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
            if (!room || !room.memory) continue;
            if (room.memory.producingBoost) markChainReagents(set, components, room.memory.producingBoost);
            const labs = room.labs || [];
            for (let l = 0; l < labs.length; l++) {
                const mem = labs[l] && labs[l].memory;
                if (!mem) continue;
                if (mem.itemNeeded) set[mem.itemNeeded] = 1;
                if (mem.neededBoost) set[mem.neededBoost] = 1;
            }
        }
        try {
            const gov = require('module.reactionGovernor');
            for (let i = 0; i < names.length; i++) {
                const boost = gov.assignedBoost(names[i]);
                if (boost) markChainReagents(set, components, boost);
            }
        } catch (e) { /* no ledger */
        }
        try {
            const siege = require('siegeReserve');
            const hold = typeof Memory !== 'undefined' && Memory._boostHold;
            const fresh = hold && hold.need && hold.room
                && (now - (hold.tick || 0) < (siege.HOLD_TICKS || 3000));
            if (fresh) {
                let haveOf = null;
                try {
                    haveOf = require('termKeep').warehouseAmount;
                } catch (e2) {
                    haveOf = null;
                }
                const stage = typeof Game !== 'undefined' && Game.rooms && Game.rooms[hold.room];
                for (const res in hold.need) {
                    const need = hold.need[res] || 0;
                    const have = stage && haveOf ? (haveOf(stage, res) || 0) : 0;
                    if (need > 0 && have < need) markChainReagents(set, components, res);
                }
            }
        } catch (e) { /* hold optional */
        }
    }
    reserveSet = set;
    const keys = Object.keys(set);
    keys.sort();
    reserveKey = keys.join(',');
    return set;
}

function reservedInputKey() {
    reservedInputSet();
    return reserveKey;
}

function meltsGhodium(resource) {
    if (!resource || typeof COMMODITIES === 'undefined') return false;
    const melt = typeof RESOURCE_GHODIUM_MELT !== 'undefined' ? RESOURCE_GHODIUM_MELT : null;
    if (melt && resource === melt) return true;
    const def = COMMODITIES[resource];
    if (!def || !def.components || !isCompressedCommodity(resource)) return false;
    const g = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
    return !!def.components[g];
}

function productionHitsReserved(resource) {
    if (!resource) return false;
    if (typeof RESOURCE_ENERGY !== 'undefined' && resource === RESOURCE_ENERGY) return false;
    if (typeof RESOURCE_BATTERY !== 'undefined' && resource === RESOURCE_BATTERY) return false;
    const def = typeof COMMODITIES !== 'undefined' && COMMODITIES[resource];
    if (def && def.components && factoryConsumesReserved(def.components, reservedInputSet())) return true;
    if (!meltsGhodium(resource)) return false;
    try {
        return require('siegeReserve').nukerGhodiumMeltBlocked();
    } catch (e) {
        return false;
    }
}

// Hungry dest for energy export. Never call dest.store / dest.energyState:
// those scan every store structure in rooms the colony shuffle has not
// visited yet (factory 85 on the first producing room).
function destLooksEnergyHungry(dest) {
    if (!dest) return false;
    if (dest._energyStateTick === Game.time && dest._energyStateCached != null) {
        return dest._energyStateCached < 2;
    }
    if (dest._usableEnergyTick === Game.time && dest._usableEnergyState != null) {
        return dest._usableEnergyState < 2;
    }
    // Storage + terminal energy only. warehouseAmount builds the full bag
    // (labs/factory) for every dest on the first factory of the shuffle.
    let energy = 0;
    if (dest.storage) energy += dest.storage.store[RESOURCE_ENERGY] || 0;
    if (dest.terminal) energy += dest.terminal.store[RESOURCE_ENERGY] || 0;
    const target = colonyRawEnergyTarget(dest);
    if (!(target > 0)) return false;
    return energy < target;
}

let hungryDestTick = -1;
let hungryDestNames = null;

function hungryEnergyDestNames() {
    if (hungryDestTick === Game.time && hungryDestNames) return hungryDestNames;
    hungryDestTick = Game.time;
    const names = [];
    const rooms = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < rooms.length; i++) {
        const dest = Game.rooms[rooms[i]];
        if (!dest || !dest.terminal) continue;
        if (destLooksEnergyHungry(dest)) names.push(rooms[i]);
    }
    hungryDestNames = names;
    return names;
}

let assignedCommTick = -1;
let assignedCommodities = null;

function roomsAssignedCommodities() {
    if (assignedCommTick === Game.time && assignedCommodities) return assignedCommodities;
    assignedCommTick = Game.time;
    assignedCommodities = Object.create(null);
    const rooms = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < rooms.length; i++) {
        const other = Game.rooms[rooms[i]];
        if (!other || !other.memory || !other.memory.commodityProduction) continue;
        const otherFactory = other.factory;
        if (!otherFactory) continue;
        try {
            if (!otherFactory.isActive()) continue;
        } catch (e) {
            continue;
        }
        assignedCommodities[other.memory.commodityProduction] = rooms[i];
    }
    return assignedCommodities;
}

class FactoryControl {
    constructor() {
    }

    static stepMargin(resource) {
        const def = typeof COMMODITIES !== 'undefined' && COMMODITIES[resource];
        if (!def || !def.components) return null;
        return batchMargin({
            product: resource,
            amount: def.amount,
            components: def.components,
        }, cachedFair);
    }

    static energyTarget(room) {
        return colonyEnergyTarget(room);
    }

    static rawEnergyTarget(room) {
        return colonyRawEnergyTarget(room);
    }

    static batteryBatchCost() {
        return COMMODITIES[RESOURCE_ENERGY]?.components[RESOURCE_BATTERY] || 50;
    }

    static batteryPackCost() {
        return COMMODITIES[RESOURCE_BATTERY]?.components[RESOURCE_ENERGY] || 600;
    }

    static roomSpareIncome(room) {
        const ei = room && room.energyInfo;
        return (ei && ei.spareIncome) || 0;
    }

    static usableEnergyState(room) {
        return roomUsableEnergyState(room);
    }

    static roomInEnergyRecovery(room) {
        if (!room) return false;
        // Named latch (Memory._energyRecovery). Stays on through a rescue
        // fill until usable energy and flow spare both recover. The spawn
        // cap is a separate early-room mode and still unpacks.
        try {
            if (require('module.energyGovernor').roomInEnergyRecovery(room)) return true;
        } catch (e) { /* governor optional */
        }
        try {
            if (require('bodyHelpers').roomInSpawnRecovery(room)) return true;
        } catch (e) { /* body helpers optional */
        }
        return false;
    }

    static wantsBatteryUnpack(room) {
        const raw = (room && room.rawEnergy) || warehouseAmount(room, RESOURCE_ENERGY) || 0;
        const target = FactoryControl.rawEnergyTarget(room);
        const recovery = FactoryControl.roomInEnergyRecovery(room);
        let unpack = false;
        try {
            unpack = require('module.energyGovernor').stepUnpack(
                !!(room && room._unpackOn === 1), raw, target, recovery
            );
        } catch (e) {
            unpack = !!(target > 0 && (raw < target * UNPACK_MULT || (recovery && raw < target)));
        }
        // The sink unpacks to feed upgrades. Stop that when free liquid is
        // negative or the empire is down to its battery reserve. A room that
        // just finished RCL8 keeps the same hold until the pool recovers;
        // its own harvest refills raw. Other short rooms are unchanged.
        if (unpack && FactoryControl.funnelBlocksUnpack(room)) unpack = false;
        if (room) room._unpackOn = unpack ? 1 : 0;
        return unpack;
    }

    static funnelBlocksUnpack(room) {
        if (!room) return false;
        const mem = room.memory;
        const named = typeof Memory !== 'undefined' && Memory && Memory._funnelRoom === room.name;
        if (!named && !(mem && mem._funnelUnpackOff)) return false;
        let still = false;
        if (named) {
            try {
                still = require('module.colonyProfile').isFunnelRoom(room);
            } catch (e) {
                return true;
            }
        }
        const finished = !!(room.memory && room.memory._funnelUnpackOff);
        let gov;
        try {
            gov = require('module.energyGovernor');
        } catch (e) {
            return true;
        }
        const view = gov.view();
        if (!still && finished) {
            if (gov.funnelUpgradeAllowed(view.pool)) {
                if (room.memory) delete room.memory._funnelUnpackOff;
                return false;
            }
            return true;
        }
        if (!still) return false;
        // The sink's own workers sitting out of energy outrank the hold.
        try {
            if (require('module.boostClaim').idleWorkerCount(room) > 0) return false;
        } catch (e) { /* idle watchdog optional */
        }
        const y = gov.batteryUnpackYield();
        const bats = y > 0 ? (view.unpack || 0) / y : 0;
        return !gov.funnelUnpackAllowed(
            view.pool, bats, gov.batteryReserveCount(view.reserve, y), FactoryControl.batteryBatchCost()
        );
    }

    static needsBatteryUnpack(room) {
        const batteryCost = FactoryControl.batteryBatchCost();
        if (warehouseAmount(room, RESOURCE_BATTERY) < batteryCost) return false;
        return FactoryControl.wantsBatteryUnpack(room);
    }

    static batteryUnpackRecovered(room) {
        return !FactoryControl.wantsBatteryUnpack(room);
    }

    static shouldContinueBatteryUnpack(room) {
        if (warehouseAmount(room, RESOURCE_BATTERY) < FactoryControl.batteryBatchCost()) return false;
        return !FactoryControl.batteryUnpackRecovered(room);
    }

    static canExportEnergy(room) {
        if (!room.terminal) return false;
        // shouldStopProduction asks this every tick, but the factory cannot
        // change recipes until its cooldown. The hungry-room scan is the same
        // answer for that whole window.
        if (room._canExportEnergyUntil > Game.time) return room._canExportEnergy;
        const terminal = room.terminal;
        const surplus = terminal.store[RESOURCE_ENERGY] - TERMINAL_ENERGY_BUFFER;
        let ok = false;
        if (surplus >= 5000) {
            const amount = Math.min(surplus, 10000);
            const hungry = hungryEnergyDestNames();
            for (let i = 0; i < hungry.length; i++) {
                const name = hungry[i];
                if (name === room.name) continue;
                const factor = 1 - Math.exp(-Game.map.getRoomLinearDistance(room.name, name) / 30);
                if (Math.ceil(amount * factor) < amount * 0.25) {
                    ok = true;
                    break;
                }
            }
        }
        room._canExportEnergyUntil = Game.time + 10;
        room._canExportEnergy = ok;
        return ok;
    }

    static rawEnergyMeetsPackThreshold(room) {
        return room.rawEnergy >= FactoryControl.rawEnergyTarget(room) * PACK_START_MULT;
    }

    static hasEnergyPackSurplus(room) {
        return room.rawEnergy >= FactoryControl.rawEnergyTarget(room) * PACK_ALWAYS_MULT;
    }

    static terminalHasExportableEnergy(room) {
        if (!room.terminal) return false;
        return (room.terminal.store[RESOURCE_ENERGY] || 0) - TERMINAL_ENERGY_BUFFER >= 5000;
    }

    static shouldPackBatteries(room) {
        // Packing locks liquid energy into bars. Enter at 1.5× the raw
        // target, hold until 1.35×, always pack at 2×. Battery-padded
        // energyState does not start a pack. The empire governor holds
        // packing while it is off, and a room in named recovery never
        // packs. The latch is cleared so the next open has to cross 1.5×
        // again. Unpacking still runs.
        try {
            if (require('module.energyGovernor').roomInEnergyRecovery(room)) {
                if (room) room._packOn = 0;
                return false;
            }
        } catch (e) { /* local pack rules still apply */
        }
        const raw = (room && room.rawEnergy) || 0;
        const target = FactoryControl.rawEnergyTarget(room);
        let govOn = false;
        try {
            govOn = require('module.energyGovernor').discretionarySpendAllowed();
        } catch (e) {
            govOn = false;
        }
        if (!govOn) {
            if (room) room._packOn = 0;
            return false;
        }
        let pack = false;
        try {
            const gov = require('module.energyGovernor');
            pack = gov.packAllowed(true, room && room._packOn === 1, raw, target);
        } catch (e) {
            pack = FactoryControl.rawEnergyMeetsPackThreshold(room);
        }
        if (room) room._packOn = pack ? 1 : 0;
        const packCost = FactoryControl.batteryPackCost();
        if (!pack) return false;
        if (raw < packCost) return false;

        // Overflow belongs in the nuker until it is loaded. Packing first
        // parks energy as batteries and the fill never sees 310k raw.
        if (roomWantsNukerEnergy(room)) return false;

        if (FactoryControl.hasEnergyPackSurplus(room)) return true;

        // Above the operating buffer: send to a hungry room if the terminal
        // already holds exportable energy, otherwise pack into batteries.
        if (FactoryControl.canExportEnergy(room) && FactoryControl.terminalHasExportableEnergy(room)) {
            return false;
        }
        return true;
    }

    static factoryBatteryInboundNeed(room) {
        if (!room) return 0;
        if (room._batInNeedTick === Game.time) return room._batInNeed;
        room._batInNeedTick = Game.time;
        const need = FactoryControl._factoryBatteryInboundNeed(room);
        room._batInNeed = need;
        return need;
    }

    static _factoryBatteryInboundNeed(room) {
        if (!room?.terminal || !FactoryControl.shouldContinueBatteryUnpack(room)) return 0;
        let need = 0;
        const factory = room.factory;
        if (factory) {
            try {
                if (factory.isActive()) {
                    need = Math.max(need, FACTORY_BATTERY_MAX - (factory.store[RESOURCE_BATTERY] || 0));
                }
            } catch (e) {
            }
        }
        const terminalBats = room.terminal.store[RESOURCE_BATTERY] || 0;
        need = Math.max(need, BATTERY_FEED_STOCK - terminalBats);
        return Math.max(0, need);
    }

    static roomNeedsBatteryInbound(room) {
        return FactoryControl.factoryBatteryInboundNeed(room) >= FactoryControl.batteryBatchCost();
    }

    // Coarse used-capacity bin for the no-recipe fingerprint. Ordinary hauls
    // stay in the same bin so they do not force a replan.
    static inventoryBin(n) {
        return Math.floor((n || 0) / 5000);
    }

    static terminalBatterySendAmount(surplus, terminalFreeCapacity) {
        const free = terminalFreeCapacity || TERMINAL_BATTERY_SEND_MAX;
        return Math.min(surplus, TERMINAL_BATTERY_SEND_MAX, free);
    }

    _factoryIsActive(factory) {
        try {
            return factory.isActive();
        } catch (e) {
            return false;
        }
    }

    _factoryHasOutputSpace(factory, resource) {
        const commodity = COMMODITIES[resource];
        if (!commodity) return false;
        const outputAmount = commodity.amount || 1;
        return factory.store.getFreeCapacity(resource) >= outputAmount;
    }

    run(room) {
        const factory = room.factory;
        if (!factory || !this._factoryIsActive(factory) || room.nukes.length) return;
        // Spread: an idle factory's recipe decision runs on its slot only, so it
        // does not stack with the planner or observer heavy ticks. A producing
        // factory always runs, so produce() and cooldown handling are unaffected.
        const spread = require('cpuSpread');
        if (!factory.memory.producing && !spread.spreadDue(spread.SPREAD_KIND.FACTORY, Game.time)) return;
        const t0 = Game.cpu.getUsed();
        try {
            this._runFactory(room, factory);
        } finally {
            const spent = Game.cpu.getUsed() - t0;
            if (typeof noteHot === 'function') noteHot('fc', room.name, spent);
        }
    }

    _runFactory(room, factory) {

        const currentTime = Game.time;
        const factoryLevel = factory.level || 0;

        if (currentTime % 1000 === 0) this._pruneTrackers();

        // Idle factory still inside its cooldown window: nothing can be
        // selected or produced this tick, so skip the store and recipe walk.
        // A producing factory never takes this exit, so produce() is unaffected.
        if (!factory.memory.producing && (tickTracker[room.name] || 0) + (cooldownTracker[room.name] || 10) > currentTime) return;

        // Render production label every tick so it stays visible during cooldown
        if (factory.memory.producing && Game.time % 5 === 0 && (!Game.cpu || Game.cpu.bucket >= 5000)) {
            const commodity = COMMODITIES[factory.memory.producing];
            const inputsReady = commodity && Object.keys(commodity.components).every(c => (factory.store[c] || 0) >= commodity.components[c]);
            let status, color;
            if (factory.cooldown) {
                status = `⚙ ${factory.memory.producing} (${factory.cooldown})`;
                color = '#00ff00';
            } else if (inputsReady) {
                status = `⚙ ${factory.memory.producing}`;
                color = '#ffff00';
            } else {
                status = `⏳ ${factory.memory.producing}`;
                color = '#ff8800';
            }
            room.visual.text(status, factory.pos.x, factory.pos.y - 0.6, {
                color, font: 'bold 0.5 Arial', align: 'center', opacity: 0.85
            });
        }

        // Under attack: stop consuming inputs; do not start new production
        if (room.memory.dangerousAttack || room.memory.evacuate) {
            if (factory.memory.producing) this.clearProduction(factory);
            return;
        }

        // Continue uses shouldStop only. isValidProductionTarget is the start gate;
        // applying its stockpile cap here would abort unpack at 25% of keep.
        // Cooldown ticks cannot produce; skip the store/recipe walk unless an
        // energy recipe's usable-energy fingerprint changed.
        if (factory.memory.producing) {
            const tSt = Game.cpu.getUsed();
            const producing = factory.memory.producing;
            const energyRecipe = producing === RESOURCE_ENERGY || producing === RESOURCE_BATTERY;
            const energyFp = `${FactoryControl.usableEnergyState(room)}|${Math.floor((room.rawEnergy || 0) / 2000)}`;
            const skipStop = factory.cooldown && (!energyRecipe || room._factoryStopFp === energyFp);
            if (!skipStop) {
                if (this.shouldStopProduction(room, factory)) {
                    this.clearProduction(factory);
                } else {
                    room._factoryStopFp = energyFp;
                }
            }
            if (typeof noteHot === 'function') noteHot('fc.st', room.name, Game.cpu.getUsed() - tSt);
        }

        // A tracker tick from the future (stale heap after a reset) must not
        // hold the factory in cooldown; elapsed time is measured from now.
        const lastRun = Math.min(tickTracker[room.name] || 0, currentTime);
        const coolDown = cooldownTracker[room.name] || 10;

        if (lastRun + coolDown > currentTime) return;
        tickTracker[room.name] = currentTime;

        if (factory.cooldown) {
            cooldownTracker[room.name] = factory.cooldown + 1;
            return;
        }

        // Decide on new production if not currently producing
        if (!factory.memory.producing) {
            const st = room.storage ? room.storage.store.getUsedCapacity() : 0;
            const tm = room.terminal ? room.terminal.store.getUsedCapacity() : 0;
            const fc = factory.store.getUsedCapacity();
            const invFp = `${FactoryControl.inventoryBin(st)}|${FactoryControl.inventoryBin(tm)}|${FactoryControl.inventoryBin(fc)}|${FactoryControl.usableEnergyState(room)}|${Math.floor((room.rawEnergy || 0) / 2000)}|${reservedInputKey()}`;
            if (room._factoryNoRecipeFp !== invFp) {
                const tDc = Game.cpu.getUsed();
                this.decideProduction(room, factory, factoryLevel);
                if (typeof noteHot === 'function') noteHot('fc.dc', room.name, Game.cpu.getUsed() - tDc);
                if (!factory.memory.producing) room._factoryNoRecipeFp = invFp;
                else delete room._factoryNoRecipeFp;
            }
        }

        // Produce if still selected. Do not re-apply isValid start caps here.
        if (factory.memory.producing) {
            const commodity = COMMODITIES[factory.memory.producing];
            if (!commodity) {
                this.clearProduction(factory);
            } else if (!Object.keys(commodity.components).every(c => (factory.store[c] || 0) >= commodity.components[c])) {
                cooldownTracker[room.name] = 3;
                return;
            } else if (!this._factoryHasOutputSpace(factory, factory.memory.producing)) {
                cooldownTracker[room.name] = 3;
                return;
            } else {
                const result = factory.produce(factory.memory.producing);
                if (result === OK) {
                    cooldownTracker[room.name] = commodity.cooldown + 1;
                    if (commodity.components && commodity.components[RESOURCE_ENERGY]) {
                        const amt = commodity.components[RESOURCE_ENERGY];
                        if (global.bumpEnergyExpense) global.bumpEnergyExpense('factory', room.name, amt);
                    }
                } else {
                    log.w(`${roomLink(room.name)} factory produce() failed for ${factory.memory.producing} (${result}), re-evaluating.`, 'FACTORY CONTROL:');
                    this.clearProduction(factory);
                    cooldownTracker[room.name] = 10;
                }
            }
        }

        // Handle targeted commodity production
        if (!factory.memory.producing) {
            const tCm = Game.cpu.getUsed();
            this.commodityProduction(room, factory, factoryLevel);
            if (typeof noteHot === 'function') noteHot('fc.cm', room.name, Game.cpu.getUsed() - tCm);
        }
    }

    clearProduction(factory) {
        const room = factory.room;
        if (room.memory.neededCommodity && factory.memory.producing === room.memory.neededCommodity) {
            delete room.memory.neededCommodity;
        }
        delete factory.memory.producing;
        delete factory.memory.stepCap;
    }

    _pruneTrackers() {
        for (const name of Object.keys(tickTracker)) {
            if (!Game.rooms[name]) {
                delete tickTracker[name];
                delete cooldownTracker[name];
            }
        }
    }

    setProduction(factory, resource, reason, stepCap) {
        factory.memory.producing = resource;
        if (stepCap) factory.memory.stepCap = stepCap;
        else delete factory.memory.stepCap;
        const commodity = COMMODITIES[resource];
        const inputs = commodity ? Object.keys(commodity.components).map(c => `${commodity.components[c]}×${c}`).join(', ') : '';
        log.i(`${roomLink(factory.room.name)} producing ${resource}${inputs ? ` (${inputs})` : ''} — ${reason}`, 'FACTORY CONTROL:');
    }

    isEmergencyProduction(resource) {
        return resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY;
    }

    shouldStopProduction(room, factory) {
        // Emergency stop is never memoized.
        if (room.memory.dangerousAttack || room.memory.evacuate) return true;

        const producing = factory.memory.producing;
        const paused = empireOpsPaused();
        const memo = factory.memory._stopMemo;
        // A factory on cooldown cannot change or restart its recipe, so the last
        // stop/continue decision holds until the cooldown ends. Reuse only while
        // the recipe, step cap, and ops-pause state are unchanged.
        if (memo && factory.cooldown > 0 && memo.until > Game.time
            && memo.producing === producing && memo.stepCap === factory.memory.stepCap
            && memo.paused === paused) {
            return memo.stop;
        }
        const stop = this._stopDecision(room, factory);
        if (factory.cooldown > 0) {
            factory.memory._stopMemo = {
                producing: producing,
                stepCap: factory.memory.stepCap,
                paused: paused,
                stop: stop,
                until: Game.time + factory.cooldown,
            };
        } else {
            delete factory.memory._stopMemo;
        }
        return stop;
    }

    _stopDecision(room, factory) {
        if (room.memory.dangerousAttack || room.memory.evacuate) return true;

        const producing = factory.memory.producing;
        if (empireOpsPaused() && producing && !this.isEmergencyProduction(producing)) {
            return true;
        }
        const commodity = COMMODITIES[producing];
        if (!commodity) {
            log.w(`${roomLink(room.name)} unknown production target ${producing}, clearing.`, 'FACTORY CONTROL:');
            return true;
        }

        const batteryStored = memoWarehouseAmount(room, RESOURCE_BATTERY);
        const batteryCost = commodity.components[RESOURCE_BATTERY] || 0;

        if (commodity.level && commodity.level !== (factory.level || 0)) {
            log.i(`${roomLink(room.name)} stopping ${producing} — factory level mismatch.`, 'FACTORY CONTROL:');
            return true;
        }

        if (producing === RESOURCE_BATTERY) {
            if (!FactoryControl.shouldPackBatteries(room)) {
                log.i(`${roomLink(room.name)} stopping battery production — pack no longer needed.`, 'FACTORY CONTROL:');
                return true;
            }
            if (this.canUnpackMineral(room, factory.level || 0)) {
                log.i(`${roomLink(room.name)} stopping battery production — mineral unpack needed.`, 'FACTORY CONTROL:');
                return true;
            }
            return false;
        }
        if (producing === RESOURCE_ENERGY) {
            if (FactoryControl.batteryUnpackRecovered(room)) {
                log.i(`${roomLink(room.name)} stopping battery→energy — usable energy restored.`, 'FACTORY CONTROL:');
                return true;
            }
            if (batteryStored < batteryCost) {
                log.i(`${roomLink(room.name)} stopping battery→energy — batteries exhausted.`, 'FACTORY CONTROL:');
                return true;
            }
            return false;
        }
        if (FactoryControl.shouldContinueBatteryUnpack(room)) {
            log.i(`${roomLink(room.name)} stopping ${producing} — usable energy low.`, 'FACTORY CONTROL:');
            return true;
        }

        if (factory.memory.stepCap && memoWarehouseAmount(room, producing) >= factory.memory.stepCap) {
            log.i(`${roomLink(room.name)} stopping ${producing} — step cap reached.`, 'FACTORY CONTROL:');
            return true;
        }
        if (factory.memory.stepCap) {
            const margin = FactoryControl.stepMargin(producing);
            if (margin != null && margin <= 0) {
                log.i(`${roomLink(room.name)} stopping ${producing} — step no longer pays.`, 'FACTORY CONTROL:');
                return true;
            }
        }
        if (memoWarehouseAmount(room, producing) >= productionCap(producing)) {
            log.i(`${roomLink(room.name)} stopping ${producing} — cap reached.`, 'FACTORY CONTROL:');
            return true;
        }
        if (commodity.components[RESOURCE_ENERGY] && producing !== RESOURCE_ENERGY && producing !== RESOURCE_BATTERY) {
            if (!roomCanBurnSurplus(room)) {
                log.i(`${roomLink(room.name)} stopping ${producing} — no energy surplus.`, 'FACTORY CONTROL:');
                return true;
            }
        }

        if (productionHitsReserved(producing)) {
            log.i(`${roomLink(room.name)} stopping ${producing} — a reaction or hold still needs an input.`, 'FACTORY CONTROL:');
            return true;
        }

        const compressing = isCompressedCommodity(producing);
        const inputFloor = compressing ? REACTION_AMOUNT : 0;
        if (Object.keys(commodity.components).some(r => {
            if (r === RESOURCE_ENERGY) return false;
            const have = compressing ? compressionInputStock(room, r) : (memoWarehouseAmount(room, r) || 0);
            const recipe = commodity.components[r] || 0;
            if (have < recipe) return true;
            return inputFloor && have < inputFloor + recipe;
        })) {
            log.i(`${roomLink(room.name)} stopping ${producing} — input running low.`, 'FACTORY CONTROL:');
            return true;
        }
        return false;
    }

    decideProduction(room, factory, factoryLevel) {
        const opsPaused = empireOpsPaused();

        // Unpack while usable energy is CRIT, or LOW with negative spare.
        // Stop once raw energy is back to target, or LOW with positive flow.
        if (FactoryControl.shouldContinueBatteryUnpack(room)) {
            this.setProduction(factory, RESOURCE_ENERGY, 'low usable energy');
            return;
        }

        // Packing is economy, not an offensive op. When rooms are hungry,
        // surplus energy should become batteries even while ops are held.
        if (opsPaused) {
            if (FactoryControl.shouldPackBatteries(room)) {
                this.setProduction(factory, RESOURCE_BATTERY, 'energy overflow');
            }
            return;
        }

        const totalFree = (room.storage ? room.storage.store.getFreeCapacity() : 0) +
            (room.terminal ? room.terminal.store.getFreeCapacity() : 0);
        const spaceTight = totalFree < FACTORY_MIN_FREE_SPACE;

        const byDeficit = (list) => {
            const scored = [];
            for (let i = 0; i < list.length; i++) {
                const resource = list[i];
                scored.push({resource, deficit: productionCap(resource) - (memoWarehouseAmount(room, resource) || 0)});
            }
            scored.sort((a, b) => b.deficit - a.deficit);
            return scored;
        };

        // Labs need the mineral, not the bar. Beats battery packing.
        const unpack = byDeficit(unpackMinerals());
        for (let i = 0; i < unpack.length; i++) {
            if (this.isValidProductionTarget(unpack[i].resource, room, factoryLevel)) {
                this.setProduction(factory, unpack[i].resource, 'decompressing');
                return;
            }
        }

        // Pack when energy is overflowing locally and cannot be sent elsewhere
        if (FactoryControl.shouldPackBatteries(room)) {
            this.setProduction(factory, RESOURCE_BATTERY, 'energy overflow');
            return;
        }

        // Compression frees space; still run it when storage is tight.
        const compressed = [];
        const bars = typeof COMPRESSED_COMMODITIES !== 'undefined' ? COMPRESSED_COMMODITIES : [];
        for (let i = 0; i < bars.length; i++) {
            if (bars[i] !== RESOURCE_BATTERY) compressed.push(bars[i]);
        }
        const pack = byDeficit(compressed);
        for (let i = 0; i < pack.length; i++) {
            if (this.isValidProductionTarget(pack[i].resource, room, factoryLevel)) {
                this.setProduction(factory, pack[i].resource, 'compressing');
                return;
            }
        }

        if (spaceTight) return;

        // Try assigned commodity
        if (room.energyState && room.memory.commodityProduction) {
            const assigned = room.memory.commodityProduction;
            // A higher tier this factory level can run, when its full chain
            // (market-priced inputs plus OPERATE_FACTORY ops) beats tier 0.
            if (this.pickChainTier(room, factory, factoryLevel, assigned)) return;
            if (this.isValidProductionTarget(assigned, room, factoryLevel)) {
                this.setProduction(factory, assigned, 'assigned commodity');
                return;
            }
            const commodity = COMMODITIES[assigned];
            if (!commodity) return;
            // Build intermediate components (factory.produce must target the component resource)
            for (const component of Object.keys(commodity.components)) {
                if (!this.isValidProductionTarget(component, room, factoryLevel)) continue;
                if (BASE_COMMODITIES.includes(component)) room.memory.neededCommodity = component;
                this.setProduction(factory, component, `component for ${assigned}`);
                return;
            }
        }
    }

    pickChainTier(room, factory, factoryLevel, assigned) {
        if (typeof COMMODITIES === 'undefined') return false;
        const chain = commodityChain(assigned, stepConsumerIndex(), COMMODITIES);
        const best = bestChainTier(chain, factoryLevel || 0, COMMODITIES, cachedFair, operateFactoryPower(), (resource, def) => {
            if (!def) return false;
            // Tier 0 is scored so a weaker higher tier does not replace it.
            // The pile can be full; this branch only compares margins.
            if (resource === assigned) return true;
            if (!isFactoryStepProduct(resource)) return false;
            if (def.level && def.level !== factoryLevel) return false;
            if ((warehouseAmount(room, resource) || 0) >= FACTORY_STEP_CAP) return false;
            if (def.components[RESOURCE_ENERGY] && !roomCanBurnSurplus(room)) return false;
            return batchStocked(room, def);
        });
        if (!best || best.resource === assigned) return false;
        this.setProduction(factory, best.resource, 'profitable chain tier', FACTORY_STEP_CAP);
        return true;
    }

    commodityProduction(room, factory, factoryLevel) {
        if (empireOpsPaused()) return;
        if (!room.mineral || !room.mineral.mineralType) return;
        const roomResource = room.mineral.mineralType;
        if (!room.memory.commodityProduction) {
            const assigned = roomsAssignedCommodities();
            for (const commodity in COMMODITY_RESOURCE_TYPES) {
                if (assigned[commodity] && assigned[commodity] !== room.name) continue;
                if (COMMODITY_RESOURCE_TYPES[commodity] === roomResource) {
                    room.memory.commodityProduction = commodity;
                    assigned[commodity] = room.name;
                    log.a(`${roomLink(room.name)} is producing ${commodity} for tier 0.`, 'FACTORY CONTROL:');
                    return;
                }
            }
        }
    }

    canUnpackMineral(room, factoryLevel) {
        if (room._unpackMineralTick === Game.time && room._unpackMineralLevel === factoryLevel) {
            return room._unpackMineral;
        }
        const minerals = unpackMinerals();
        let ok = false;
        for (let i = 0; i < minerals.length; i++) {
            if (this.isValidProductionTarget(minerals[i], room, factoryLevel)) {
                ok = true;
                break;
            }
        }
        room._unpackMineralTick = Game.time;
        room._unpackMineralLevel = factoryLevel;
        room._unpackMineral = ok;
        return ok;
    }

    isValidProductionTarget(resource, room, factoryLevel) {
        const commodity = COMMODITIES[resource];
        if (!commodity) return false;
        if (commodity.level && commodity.level !== factoryLevel) return false;

        // Validate battery↔energy conversions against their specific inputs
        if (resource === RESOURCE_ENERGY) {
            return FactoryControl.shouldContinueBatteryUnpack(room);
        }
        if (resource === RESOURCE_BATTERY) {
            const needed = FactoryControl.batteryPackCost();
            return FactoryControl.shouldPackBatteries(room) && room.rawEnergy >= needed;
        }

        if (memoWarehouseAmount(room, resource) >= productionCap(resource)) return false;

        // Skip energy-consuming commodities unless the room has overflow flow
        if (commodity.components[RESOURCE_ENERGY] && resource !== RESOURCE_ENERGY && resource !== RESOURCE_BATTERY) {
            if (!roomCanBurnSurplus(room)) return false;
        }

        // A live cook, an assigned plan, or a boost hold keeps the mineral.
        // Ghodium melt also waits while a nuker is under its G floor.
        // The room picks the recipe up again once that demand is gone.
        if (productionHitsReserved(resource)) return false;

        return Object.keys(commodity.components).every(component => {
            const required = commodity.components[component];
            const compressing = isCompressedCommodity(resource) && component !== RESOURCE_ENERGY;
            const stock = compressing ? compressionInputStock(room, component) : (memoWarehouseAmount(room, component) || 0);
            if (stock < required) return false;
            if (!compressing) return true;
            return stock >= compressInputStart();
        });
    }

}

profiler.registerClass(FactoryControl, 'FactoryControl');
FactoryControl.BATTERY_FEED_STOCK = BATTERY_FEED_STOCK;
FactoryControl.FACTORY_BATTERY_MAX = FACTORY_BATTERY_MAX;
FactoryControl.TERMINAL_BATTERY_SEND_MAX = TERMINAL_BATTERY_SEND_MAX;
FactoryControl.warehouseMineral = warehouseMineral;
FactoryControl.memoWarehouseAmount = memoWarehouseAmount;
FactoryControl.compressionWarehouseSpare = function (room, resource) {
    return Math.max(0, warehouseMineral(room, resource) - REACTION_AMOUNT);
};
module.exports = FactoryControl;
