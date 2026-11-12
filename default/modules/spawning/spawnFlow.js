/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Colony energy-flow helpers shared across spawn queue runners.
 */

/** Energy/tick we try to keep as net surplus even at energyState 3. */
const ENERGY_ACCRUAL_FLOOR = 10;
/** Home harvest below this fraction of pot still stresses a stocked room. */
const HOME_HARVEST_MISS = 0.85;

/**
 * Standing energy in the RCL8 controller link. A 1-WORK upgrader spends 1/tick;
 * the buffer has to clear the 200-energy link send minimum or the refill never
 * qualifies and the controller downgrades on a full storage.
 */
const RCL8_CONTROLLER_LINK_TARGET = 400;
const RCL8_CONTROLLER_LINK_MIN = 100;

/** Controller-link WORK feed while RCL 7 and the room is below target. */
const UPGRADER_FEED_WORK_POOR = 5;
const UPGRADER_FEED_WORK_RECOVERING = 12;

/**
 * WORK the controller link will actually feed. Undefined = no cap (RCL8,
 * RCL<7, funnel, or energyState 2+). Matches scaledControllerTarget in
 * linkController. RCL7 keeps the 5/12W throttle so the RCL8 stockpile
 * can actually form; pre-RCL7 sizes from upgradeAccrualFloor instead.
 */
function upgraderFeedWorkCap(room) {
    const rcl = (room && room.controller && room.controller.level) || (room && room.level) || 0;
    if (rcl >= 8 || rcl < 7) return;
    try {
        if (require('module.colonyProfile').isFunnelRoom(room)) return;
    } catch (e) { /* colonyProfile optional at boot */
    }
    const state = usableEnergyState(room);
    if (state <= 0) return UPGRADER_FEED_WORK_POOR;
    if (state === 1) return UPGRADER_FEED_WORK_RECOVERING;
}

/**
 * Spare/trend stress only when the room cannot afford its economy. Stocked
 * rooms spending surplus (factory, repair, haulers) are not stressed; a
 * stocked room whose home sources sit idle still is.
 */
function isFlowStressed(room, spareIncome, trend, homeSnap) {
    if (!(spareIncome < ENERGY_ACCRUAL_FLOOR || trend < -2)) return false;
    if (usableEnergyState(room) < 2) return true;
    if (!homeSnap || !(homeSnap.harvestPot >= 10)) return false;
    return homeSnap.income < homeSnap.harvestPot * HOME_HARVEST_MISS
        || (homeSnap.idleSources || 0) >= 1;
}

/** Per-tick energy state cached by Colony before spawn queues run. */
function spawnEnergyState(room) {
    if (room && room._spawnEnergyState !== undefined) return room._spawnEnergyState;
    return room ? room.energyState : 0;
}

/**
 * Energy the room can spend. Storage rooms score raw energy against the
 * liquid operating target — energyState counts batteries, so bodies stay full
 * while the spawn cannot pay for them. Pre-storage rooms still use spawn fill.
 */
function usableEnergyState(room) {
    if (!room) return 0;
    if (room._usableEnergyTick === Game.time) return room._usableEnergyState;
    let state;
    if (!room.storage && !room.terminal) {
        state = spawnEnergyState(room) || 0;
    } else {
        let target = 0;
        try {
            target = require('module.colonyProfile').rawEnergyTarget(room);
        } catch (e) {
            target = 0;
        }
        let energy;
        if (room._rawEnergyTick === Game.time && room._rawEnergy != null) {
            energy = room._rawEnergy;
        } else {
            energy = require('termKeep').warehouseAmount(room, RESOURCE_ENERGY);
        }
        if (!(target > 0)) state = 2;
        else if (energy > target * 1.5) state = 3;
        else if (energy >= target) state = 2;
        else if (energy > target * 0.5) state = 1;
        else state = 0;
    }
    room._usableEnergyTick = Game.time;
    room._usableEnergyState = state;
    return state;
}

/**
 * Defense spending uses the better of liquid vs total wealth. energyState
 * counts batteries against the stockpile; usableEnergyState counts raw
 * against the operating buffer. Factory packing parks raw near that buffer
 * while batteries push wealth to surplus — walls need the surplus signal.
 * A high-raw room that has not packed yet is the opposite: liquid surplus,
 * wealth still below stockpile, and a 200k cap would leave paper ramparts.
 */
function barrierEnergyState(room) {
    return Math.max(spawnEnergyState(room) || 0, usableEnergyState(room) || 0);
}

function batteryEnergyEquiv(amount) {
    return Math.floor(((amount || 0) / 50) * 600 * 0.9);
}

function roomStockEnergy(room) {
    if (!room) return 0;
    if (room._stockEnergyTick === Game.time && room._stockEnergy != null) return room._stockEnergy;
    let raw;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) raw = room._rawEnergy;
    else raw = (typeof room.rawEnergy === 'number') ? room.rawEnergy : 0;
    let batteries = 0;
    try {
        batteries = require('termKeep').warehouseAmount(room, RESOURCE_BATTERY) || 0;
    } catch (e) {
        const storeOf = (s) => (s && s.store && s.store[RESOURCE_BATTERY]) || 0;
        batteries = storeOf(room.storage) + storeOf(room.terminal) + storeOf(room.factory);
    }
    room._stockEnergyTick = Game.time;
    room._stockEnergy = raw + batteryEnergyEquiv(batteries);
    return room._stockEnergy;
}

function rampartHitsMax(rcl) {
    if (typeof RAMPART_HITS_MAX !== 'undefined' && RAMPART_HITS_MAX && RAMPART_HITS_MAX[rcl]) {
        return RAMPART_HITS_MAX[rcl];
    }
    return rcl >= 8 ? 300000000 : 30000000;
}

/** Pump cap for wallers/drones. Maintenance goes to hitsMax separately. */
function barrierHitsTarget(room, maintenance) {
    const rcl = (room && room.controller && room.controller.level != null)
        ? room.controller.level
        : ((room && room.level) || 0);
    const energyState = barrierEnergyState(room);
    if (rcl >= 8 && maintenance) return rampartHitsMax(rcl);
    let target;
    if (rcl >= 8) {
        if (energyState >= 3) {
            const stock = roomStockEnergy(room);
            if (stock >= 2000000) target = 50000000;
            else if (stock >= 1000000) target = 20000000;
            else target = 10000000;
        } else if (energyState >= 2) target = 2000000;
        else target = 200000;
    } else {
        target = 100000;
        if (rcl >= 6) target = 5000000;
        if (energyState < 2) target = Math.min(target, 200000);
    }
    return raiseBarrierForSafeMode(room, target, rcl, energyState);
}

/**
 * Safe mode is free build time. Raise the rampart cap by the hits half the
 * surplus liquid energy can buy, spread across the seal. The operating
 * reserve stays put, and a hungry room (energy state under 2) does not raise.
 */
function raiseBarrierForSafeMode(room, base, rcl, energyState) {
    const ctrl = room && room.controller;
    if (!ctrl || !ctrl.my || !(ctrl.safeMode > 0) || energyState < 2) return base;
    let raw;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) raw = room._rawEnergy;
    else if (typeof room.rawEnergy === 'number') raw = room.rawEnergy;
    else raw = roomStockEnergy(room);
    let reserve = 0;
    if (room._barrierReserveTick === Game.time && room._barrierReserve != null) {
        reserve = room._barrierReserve;
    } else {
        try {
            reserve = require('module.colonyProfile').rawEnergyTarget(room) || 0;
        } catch (e) {
            reserve = 0;
        }
        room._barrierReserveTick = Game.time;
        room._barrierReserve = reserve;
    }
    const surplus = raw - reserve;
    if (!(surplus >= 10000)) return base;
    const count = (room.barriers && room.barriers.length) || (room.ramparts && room.ramparts.length) || 0;
    if (!count) return base;
    const extra = Math.floor((surplus * 0.5) * 100 / count);
    if (extra <= 0) return base;
    const raised = base + extra;
    const max = rampartHitsMax(rcl);
    return raised < max ? raised : max;
}

function getFlowContext(room) {
    const energyInfo = room.energyInfo;
    const trend = (energyInfo && energyInfo.trend) || 0;
    const spareIncome = (energyInfo && energyInfo.spareIncome) || 0;
    const flowSpare = (energyInfo && typeof energyInfo.flowSpare === 'number')
        ? energyInfo.flowSpare
        : spareIncome + ((energyInfo && energyInfo.militarySpawnExpense) || 0);
    const flowStressed = energyInfo && typeof energyInfo.flowStressed === 'boolean'
        ? energyInfo.flowStressed
        : isFlowStressed(room, spareIncome, trend);
    return {
        energyInfo,
        trend,
        spareIncome,
        flowSpare,
        trendOk: trend >= -2,
        flowHealthy: trend >= 0,
        flowStressed,
    };
}

/**
 * WORK on the single RCL8 upgrader. Downgrade prevention is 1 WORK.
 * Above the operating buffer, with no RCL<8 funnel room, one creep spends
 * spare income up to the 15 energy/tick controller cap. Same creep either way.
 */
const RCL8_UPGRADE_CAP = 15;

function rcl8UpgradeCap() {
    if (typeof CONTROLLER_MAX_UPGRADE_PER_TICK === 'number' && CONTROLLER_MAX_UPGRADE_PER_TICK > 0) {
        return CONTROLLER_MAX_UPGRADE_PER_TICK;
    }
    return RCL8_UPGRADE_CAP;
}

function rcl8UpgradeWorkFromSignals(signals) {
    const s = signals || {};
    if ((s.rcl || 0) < 8) return 1;
    if (s.funnelActive || s.flowStressed || (s.trend || 0) < 0 || (s.energyState || 0) < 3) return 1;
    const gross = Math.max(0, s.spareIncome || 0) + Math.max(0, s.currentUpgrade || 0);
    const budget = Math.floor(gross - ENERGY_ACCRUAL_FLOOR);
    if (!(budget > 1)) return 1;
    return Math.max(1, Math.min(rcl8UpgradeCap(), budget));
}

/**
 * Standing controller-link energy. Maintenance stays a sendable batch (or the
 * drip minimum once a leftover fat body would otherwise drink the harvest).
 * Surplus spend sizes the batch to the live WORK so the link can keep up.
 */
function rcl8LinkTargetFromSignals(signals) {
    const s = signals || {};
    const cap = s.linkCap > 0 ? s.linkCap : 800;
    const work = Math.max(1, s.upgradeWork || 1);
    if (!s.surplus) {
        if (work > 2) return Math.min(cap, RCL8_CONTROLLER_LINK_MIN);
        return Math.min(cap, RCL8_CONTROLLER_LINK_TARGET);
    }
    const feedTicks = s.feedTicks > 0 ? s.feedTicks : 40;
    return Math.min(cap, Math.max(RCL8_CONTROLLER_LINK_TARGET, work * feedTicks));
}

/** Source links may top the controller only for the 1-WORK drip, or while spending surplus. */
function rcl8SteerHarvestToController(signals) {
    const s = signals || {};
    if (!s.needsDrip) return false;
    if (s.surplus) return true;
    return (s.upgradeWork || 1) <= 2;
}

function empireFunnelActive() {
    try {
        return !!require('module.colonyProfile').pickFunnelRoom();
    } catch (e) {
        // Fail closed: a missing profile must not turn RCL8 rooms into GCL sinks.
        return true;
    }
}

function rcl8UpgradeSignals(room) {
    const rcl = (room && room.controller && room.controller.level) || (room && room.level) || 0;
    const flow = getFlowContext(room || {});
    const diag = room && room.energyDiag;
    return {
        rcl,
        funnelActive: empireFunnelActive(),
        energyState: usableEnergyState(room),
        trend: flow.trend,
        flowStressed: flow.flowStressed,
        spareIncome: flow.spareIncome,
        currentUpgrade: (diag && diag.upgradeExpense) || 0,
    };
}

function rcl8SurplusUpgradeWork(room) {
    return rcl8UpgradeWorkFromSignals(rcl8UpgradeSignals(room));
}

function rcl8LinkCap() {
    return typeof LINK_CAPACITY === 'number' && LINK_CAPACITY > 0 ? LINK_CAPACITY : 800;
}

function rcl8ControllerLinkTarget(room, upgradeWork) {
    return rcl8LinkTargetFromSignals({
        upgradeWork,
        surplus: rcl8SurplusUpgradeWork(room) > 1,
        linkCap: rcl8LinkCap(),
    });
}

/** Hub manager stages a batch only while the controller link is under half its target. */
function rcl8HubShouldStage(room, controllerEnergy) {
    const spending = rcl8SurplusUpgradeWork(room) > 1;
    if (!spending) return (controllerEnergy || 0) < RCL8_CONTROLLER_LINK_MIN;
    const work = (room && room.energyDiag && room.energyDiag.upgradeExpense) || 1;
    const target = rcl8LinkTargetFromSignals({
        upgradeWork: work,
        surplus: true,
        linkCap: rcl8LinkCap(),
    });
    return (controllerEnergy || 0) < target * 0.5;
}

/** Discretionary sinks that spend income every tick (factory recipes, optional tower repair). */
function roomCanBurnSurplus(room) {
    const energyState = spawnEnergyState(room) || 0;
    if (energyState < 3) return false;
    const {spareIncome, flowStressed, trend} = getFlowContext(room);
    return !flowStressed && spareIncome >= ENERGY_ACCRUAL_FLOOR && trend >= 0;
}

/** Leave this much stock (raw + batteries) after a nuker fill. */
const NUKER_ENERGY_FLOOR = 10000;

/**
 * Nuker energy is a one-time fill from the stockpile (up to 300k) and is not
 * counted in rawEnergy. Only a room that is already processing power fills
 * one. Surplus elsewhere ships to that room instead.
 */
function roomCanFillNuker(room) {
    return roomCanProcessPower(room);
}

/**
 * Packed rooms sit near the raw operating target (~150–320k) and park the
 * rest as batteries. Scoring the 300k lump against rawEnergy alone means a
 * surplus room never starts the fill. Use total wealth.
 */
function roomCanAffordNukerEnergy(room, need) {
    if (!room || !(need > 0)) return false;
    if (!roomCanFillNuker(room)) return false;
    return roomStockEnergy(room) >= need + NUKER_ENERGY_FLOOR;
}

/** Liquid energy that must stay in the warehouse while hauling to a nuker. */
function nukerEnergyKeep(room) {
    try {
        const target = require('module.colonyProfile').rawEnergyTarget(room);
        if (target > 0) return target;
    } catch (e) { /* profile unavailable */
    }
    return NUKER_ENERGY_FLOOR;
}

/**
 * Energy above the operating buffer. Warehouse pulls use this so a packed
 * room drips income into the nuker instead of draining spawn fuel and then
 * unpacking for thousands of ticks.
 */
function nukerEnergySpare(room) {
    if (!room) return 0;
    let raw;
    if (room._rawEnergyTick === Game.time && room._rawEnergy != null) raw = room._rawEnergy;
    else raw = (typeof room.rawEnergy === 'number') ? room.rawEnergy : 0;
    return Math.max(0, raw - nukerEnergyKeep(room));
}

function roomWantsNukerEnergy(room) {
    const nuker = room && room.nuker;
    if (!nuker || !nuker.store) return false;
    const need = nuker.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
    return need > 0 && roomCanAffordNukerEnergy(room, need);
}

/** Minimum a sink requests once the empire has at least this much power. */
const POWER_SINK_FLOOR = 5000;
/** Per-core cap. Terminal-sized so a launch room can empty into a core that still has energy in storage. */
const POWER_SINK_CAP = 300000;
/** Stop new power-bank ops at the warehouse cap. */
const POWER_STOCK_TARGET = POWER_SINK_CAP;
/** Resume banks only after we burn/sell well below the cap (hysteresis). */
const POWER_STOCK_RESUME = Math.floor(POWER_SINK_CAP / 2);

function roomHasActivePowerSpawn(room) {
    const spawn = room && room.powerSpawn;
    if (!spawn) return false;
    try {
        if (spawn.isActive && !spawn.isActive()) return false;
    } catch (e) {
        return false;
    }
    return true;
}

function storeAmt(store, resource) {
    return (store && store[resource]) || 0;
}

function roomStoreAmount(room, resource) {
    if (!room) return 0;
    return storeAmt(room.storage && room.storage.store, resource)
        + storeAmt(room.terminal && room.terminal.store, resource)
        + storeAmt(room.factory && room.factory.store, resource);
}

/** energyState 3 without warehouseBag / ally-request side effects. */
function roomLooksEnergyRich(room) {
    if (!room) return false;
    if (room._spawnEnergyState !== undefined) return room._spawnEnergyState >= 3;
    if (room._energyStateTick === Game.time && room._energyStateCached != null) {
        return room._energyStateCached >= 3;
    }
    if (room._usableEnergyTick === Game.time && room._usableEnergyState != null) {
        return room._usableEnergyState >= 3;
    }
    const energy = roomStoreAmount(room, RESOURCE_ENERGY);
    const bats = roomStoreAmount(room, RESOURCE_BATTERY);
    const equiv = energy + Math.floor((bats / 50) * 600 * 0.9);
    let target = 0;
    try {
        const profile = require('module.colonyProfile');
        target = (profile.stockpileTarget && profile.stockpileTarget(room))
            || (profile.rawEnergyTarget && profile.rawEnergyTarget(room))
            || 0;
    } catch (e) { /* profile unavailable */
    }
    if (!(target > 0)) return equiv > 250000;
    return equiv > target * 1.5;
}

let powerSinkTick = -1;
let powerHoldNames = null;
let powerProcessNames = null;
let powerSinkKeep = 0;
let powerHarvestOpen = true;
let powerProcessSticky = new Set();

/**
 * Liquid energy at the operating target is enough to feed processPower.
 * energyState 3 (1.5× stockpile, including batteries) stranded conversion in
 * rooms that were already at target with hundreds of thousands of raw energy.
 * Stay on while state is 1 so one processPower tick (and battery unpack)
 * does not immediately shut the spawn off.
 */
function roomCanAffordPowerProcess(room) {
    if (!room) return false;
    const state = usableEnergyState(room);
    if (state >= 2) return true;
    return state >= 1 && powerProcessSticky.has(room.name);
}

/**
 * Empire power warehouses in rooms whose stationed eco has OPERATE_POWER —
 * those are the spawns they buff. processPower runs there once the room has
 * liquid energy at the operating target (usableEnergyState >= 2). Other rooms
 * keep none and ship in. With no assigned operator, surplus RCL8 cores still
 * burn so GPL is not stranded.
 *
 * Spare income is the wrong signal. processPower spends 50 energy/tick (more
 * with OPERATE_POWER) and that cost is booked into spareIncome, so a flow
 * check shuts the spawn off as soon as it starts. Liquid stockpile is the fuel.
 */
function refreshPowerSinks() {
    if (powerSinkTick === Game.time && powerHoldNames) return;
    powerSinkTick = Game.time;
    const holders = [];
    const ready = [];
    const fallback = [];
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let isCore = function () {
        return false;
    };
    try {
        isCore = require('module.colonyProfile').isCoreRoom;
    } catch (e) { /* profile unavailable */
    }
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room || !room.terminal || !roomHasActivePowerSpawn(room)) continue;
        const surplus = roomLooksEnergyRich(room);
        if (isCore(room)) {
            holders.push(room.name);
            if (surplus) ready.push(room.name);
        } else if (surplus) {
            fallback.push(room.name);
        }
    }
    let assigned = [];
    try {
        assigned = require('powerSpec').getPowerProcessRoomNames() || [];
    } catch (e) {
        assigned = [];
    }
    const assignedHold = [];
    const assignedReady = [];
    for (let i = 0; i < assigned.length; i++) {
        const room = Game.rooms[assigned[i]];
        if (!room || !roomHasActivePowerSpawn(room)) continue;
        assignedHold.push(assigned[i]);
        if (roomCanAffordPowerProcess(room)) assignedReady.push(assigned[i]);
    }
    // OPERATE_POWER stations are the only sinks. Hold power on the stations
    // that can burn this tick so it is not parked in an energy-poor buff room.
    // Do not burn unbuffed spawns while a station exists.
    let chosen;
    if (assigned.length) {
        chosen = assignedReady.length ? assignedReady : assignedHold;
        powerHoldNames = new Set(chosen);
        powerProcessNames = new Set(assignedReady);
        powerProcessSticky = new Set(assignedReady);
    } else {
        chosen = holders.length ? holders : fallback;
        powerHoldNames = new Set(chosen);
        powerProcessNames = new Set(holders.length ? ready : fallback);
        powerProcessSticky = new Set();
    }
    let total = 0;
    if (chosen.length) {
        for (let i = 0; i < names.length; i++) {
            total += roomStoreAmount(Game.rooms[names[i]], RESOURCE_POWER);
        }
    }
    if (!chosen.length || !(total > 0)) {
        powerSinkKeep = 0;
        return;
    }
    let share = Math.ceil(total / chosen.length);
    if (total >= POWER_SINK_FLOOR) share = Math.max(share, POWER_SINK_FLOOR);
    powerSinkKeep = Math.min(POWER_SINK_CAP, share);
}

function roomIsPowerSink(room) {
    if (!room || !room.name) return false;
    refreshPowerSinks();
    return powerHoldNames.has(room.name);
}

/** Terminal keep for an OPERATE_POWER station (or surplus-core fallback). Zero elsewhere. */
function powerSinkKeepAmount(room) {
    if (!roomIsPowerSink(room)) return 0;
    return powerSinkKeep;
}

function roomCanProcessPower(room) {
    if (!room || !room.name) return false;
    refreshPowerSinks();
    return powerProcessNames.has(room.name);
}

function empirePowerStock() {
    return typeof getResourceTotal === 'function' ? (getResourceTotal(RESOURCE_POWER) || 0) : 0;
}

/**
 * New power banks are expensive military ops. Pause them while the warehouse
 * can feed processPower; resume after stock drops well below the cap so one
 * processed tick does not spawn a 3-attacker wave.
 */
function empireNeedsPower() {
    const stock = empirePowerStock();
    if (stock >= POWER_STOCK_TARGET) powerHarvestOpen = false;
    else if (stock < POWER_STOCK_RESUME) powerHarvestOpen = true;
    return powerHarvestOpen;
}

function roomHasPositiveFlow(room) {
    const {spareIncome, flowStressed} = getFlowContext(room);
    return !flowStressed && spareIncome >= ENERGY_ACCRUAL_FLOOR;
}

function noteNukerEnergyDeposit(dest, resource, amount) {
    if (resource && resource !== RESOURCE_ENERGY) return;
    if (!dest || dest.structureType !== STRUCTURE_NUKER) return;
    if (!(amount > 0)) return;
    if (global.bumpEnergyExpense) global.bumpEnergyExpense('nuke', dest.room.name, amount);
}

// Peace keeps a 100-energy gap so one repair shot does not yank every hauler.
// Threat closes that gap: a tower that can still take a load gets it.
const TOWER_FILL_PEACE_GAP = 100;
const TOWER_FILL_THREAT_GAP = 50;
const TOWER_FILL_URGENT = 500;

function towerEnergyCap() {
    return typeof TOWER_CAPACITY === 'number' ? TOWER_CAPACITY : 1000;
}

const towersEngagedTick = {};

function markTowersEngaged(roomName) {
    if (!roomName) return;
    towersEngagedTick[roomName] = Game.time;
}

function roomTowerThreat(room) {
    if (!room) return false;
    if (room._towersEngaged) return true;
    const engaged = towersEngagedTick[room.name];
    if (engaged === Game.time || engaged === Game.time - 1) return true;
    if (room.memory && room.memory.dangerousAttack) return true;
    return false;
}

/** Energy level haulers should bring a tower back up to. */
function towerFillFloor(room) {
    const gap = roomTowerThreat(room) ? TOWER_FILL_THREAT_GAP : TOWER_FILL_PEACE_GAP;
    return towerEnergyCap() - gap;
}

function towerUnderFloor(tower, floor) {
    if (!tower || !tower.store || !tower.my) return false;
    if ((tower.store.getFreeCapacity(RESOURCE_ENERGY) || 0) <= 0) return false;
    return (tower.store[RESOURCE_ENERGY] || 0) < floor;
}

function closestTowerUnder(pos, room, floor) {
    const towers = (room && room.towers) || [];
    let best = null;
    let bestRange = 999;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!towerUnderFloor(tower, floor)) continue;
        const range = pos.getRangeTo(tower);
        if (range < bestRange) {
            best = tower;
            bestRange = range;
        }
    }
    return best;
}

function lowestTowerUnder(room, floor) {
    const towers = (room && room.towers) || [];
    let best = null;
    let bestEnergy = Infinity;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!towerUnderFloor(tower, floor)) continue;
        const energy = tower.store[RESOURCE_ENERGY] || 0;
        if (energy < bestEnergy) {
            best = tower;
            bestEnergy = energy;
        }
    }
    return best;
}

function liveColonyLink(id) {
    if (!id) return null;
    const obj = Game.getObjectById(id);
    if (!obj || obj.structureType !== STRUCTURE_LINK || !obj.store) return null;
    if (obj.isActive && !obj.isActive()) return null;
    return obj;
}

function colonyControllerPadDump(colony) {
    if (!colony || !colony.controller || colony.controller.level >= 8) return null;
    // Hub manager is 0-MOVE on the hub. It can fill a controller link, not
    // the container. RCL5 has two link slots (hub + source), so skipping the
    // pad here left the upgrade container empty on a full storage.
    if (liveColonyLink(colony.memory && colony.memory.controllerLink)) return null;
    const pad = global.resolveControllerContainer && global.resolveControllerContainer(colony);
    if (!pad || !pad.store || pad.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return null;
    return pad;
}

function resolveColonyWarehouse(colony) {
    if (!colony) return null;
    if (colony.storage && colony.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return colony.storage;
    if (colony.terminal && colony.terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return colony.terminal;
    if (colony.memory && colony.memory.protoStorage) {
        const proto = Game.getObjectById(colony.memory.protoStorage);
        colony.protoStorage = proto;
        if (proto && proto.store && proto.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return proto;
    }
    return null;
}

function spawnEnergyHungry(colony) {
    if (!colony) return false;
    const cap = colony.energyCapacityAvailable || 0;
    const avail = colony.energyAvailable || 0;
    return cap > 0 && avail < cap * 0.85;
}

/** Keep this much on the controller container so a parked upgrader is not idle. */
const CONTROLLER_PAD_DRIP = 200;
/** Harvest buffer on the pad while RCL<7 is still below stockpile target. */
const CONTROLLER_PAD_WORKING = 800;

function colonyWarehouseEnergy(colony) {
    if (!colony) return 0;
    if (colony._rawEnergyTick === Game.time && colony._rawEnergy != null) return colony._rawEnergy;
    if (typeof colony.rawEnergy === 'number') return colony.rawEnergy;
    try {
        return require('termKeep').warehouseAmount(colony, RESOURCE_ENERGY) || 0;
    } catch (e) {
        let n = 0;
        if (colony.storage && colony.storage.store) n += colony.storage.store[RESOURCE_ENERGY] || 0;
        if (colony.terminal && colony.terminal.store) n += colony.terminal.store[RESOURCE_ENERGY] || 0;
        return n;
    }
}

function roomHasLiveUpgrader(room) {
    const creeps = (room && room.myCreeps) || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
        return true;
    }
    return false;
}

function controllerPadEnergy(pad) {
    return (pad && pad.store && pad.store[RESOURCE_ENERGY]) || 0;
}

/**
 * Pull warehouse energy onto the controller pad: drip while parked upgraders
 * would idle, or fill from surplus at energyState 2+.
 */
function controllerPadNeedsHaulerFill(room) {
    const pad = colonyControllerPadDump(room);
    if (!pad) return false;
    if (controllerPadEnergy(pad) < CONTROLLER_PAD_DRIP) return true;
    return usableEnergyState(room) >= 2 && pad.store.getFreeCapacity(RESOURCE_ENERGY) > 200;
}

/**
 * Spawn first. Then either dump surplus onto the pad (energyState 2+) or drip
 * just enough that parked upgraders keep working. Remotes used to skip the
 * pad until the stockpile target, which left 4 idle bodies on an empty RCL4
 * container while storage filled. Pre-RCL7 delivers harvest up to a working
 * buffer; warehouse pull stays a drip so the stockpile still grows.
 */
function shouldPreferControllerPad(colony, warehouse) {
    const pad = colonyControllerPadDump(colony);
    if (!pad) return false;
    if (spawnEnergyHungry(colony)) return false;
    if (colony.storage || colony.terminal) {
        if (usableEnergyState(colony) >= 2) return true;
        const rcl = (colony.controller && colony.controller.level) || colony.level || 0;
        if (rcl < 7 && controllerPadEnergy(pad) < CONTROLLER_PAD_WORKING) return true;
        if (controllerPadEnergy(pad) >= CONTROLLER_PAD_DRIP) return false;
        if (!roomHasLiveUpgrader(colony)) return false;
        const spawnFloor = typeof SPAWN_ENERGY_CAPACITY === 'number' ? SPAWN_ENERGY_CAPACITY : 300;
        return colonyWarehouseEnergy(colony) >= spawnFloor;
    }
    if (warehouse && warehouse.store) {
        const stored = warehouse.store[RESOURCE_ENERGY] || 0;
        if (stored >= CONTAINER_CAPACITY * 0.5) return true;
        if (controllerPadEnergy(pad) >= CONTROLLER_PAD_DRIP || !roomHasLiveUpgrader(colony)) return false;
        return stored > 0;
    }
    return true;
}

module.exports = {
    ENERGY_ACCRUAL_FLOOR,
    isFlowStressed,
    RCL8_CONTROLLER_LINK_TARGET,
    RCL8_CONTROLLER_LINK_MIN,
    RCL8_UPGRADE_CAP,
    rcl8UpgradeWorkFromSignals,
    rcl8LinkTargetFromSignals,
    rcl8SteerHarvestToController,
    rcl8SurplusUpgradeWork,
    rcl8ControllerLinkTarget,
    rcl8HubShouldStage,
    UPGRADER_FEED_WORK_POOR,
    UPGRADER_FEED_WORK_RECOVERING,
    upgraderFeedWorkCap,
    spawnEnergyState,
    usableEnergyState,
    barrierEnergyState,
    barrierHitsTarget,
    getFlowContext,
    roomCanBurnSurplus,
    roomCanFillNuker,
    roomCanAffordNukerEnergy,
    nukerEnergySpare,
    roomWantsNukerEnergy,
    roomCanProcessPower,
    roomIsPowerSink,
    powerSinkKeepAmount,
    empirePowerStock,
    empireNeedsPower,
    POWER_STOCK_TARGET,
    POWER_STOCK_RESUME,
    roomHasPositiveFlow,
    noteNukerEnergyDeposit,
    TOWER_FILL_URGENT,
    towerFillFloor,
    closestTowerUnder,
    lowestTowerUnder,
    roomTowerThreat,
    markTowersEngaged,
    colonyControllerPadDump,
    resolveColonyWarehouse,
    spawnEnergyHungry,
    shouldPreferControllerPad,
    CONTROLLER_PAD_DRIP,
    CONTROLLER_PAD_WORKING,
    controllerPadNeedsHaulerFill,
};