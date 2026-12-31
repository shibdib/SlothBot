/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Per-room terminal keep amounts.
 */

const {isLaunchRoom, isCoreRoom} = require('module.colonyProfile');

function powerKeepAmount(room) {
    if (!room || !room.terminal) return 0;
    try {
        return require('spawnFlow').powerSinkKeepAmount(room) || 0;
    } catch (e) {
        return 0;
    }
}

// One lab load. Enough to pre-reserve upgrader WORK boosts so spawn/claim can start.
const UPGRADE_BOOST_WORKING_STOCK = 3000;
const CORE_BAR_KEEP = 10000;
// A hub or core keeps about one lab fill of a base mineral. A lab room only
// needs one fill of its reagent, not a 10k pile.
const BASE_MINERAL_KEEP = 3000;
// A sole-source room (its own mineral feeds its own commodity) keeps only a
// small working stock, so the rest of the mineral can leave for labs elsewhere.
const SELF_MINERAL_KEEP = 5000;
const COMBAT_BOOST_TYPES = ['attack', 'ranged_attack', 'heal', 'tough', 'dismantle', 'move'];

let ALL_BOOSTS_SET = null;
let ALL_COMMODITIES_SET = null;
let COMPRESSED_SET = null;
let BASE_MINERALS_SET = null;

function asSet(list, cached) {
    if (cached) return cached;
    return list && list.length ? new Set(list) : null;
}

function boostSet() {
    if (!ALL_BOOSTS_SET && typeof ALL_BOOSTS !== 'undefined') ALL_BOOSTS_SET = asSet(ALL_BOOSTS);
    return ALL_BOOSTS_SET;
}

function commoditySet() {
    if (!ALL_COMMODITIES_SET && typeof ALL_COMMODITIES !== 'undefined') ALL_COMMODITIES_SET = asSet(ALL_COMMODITIES);
    return ALL_COMMODITIES_SET;
}

function compressedSet() {
    if (!COMPRESSED_SET && typeof COMPRESSED_COMMODITIES !== 'undefined') COMPRESSED_SET = asSet(COMPRESSED_COMMODITIES);
    return COMPRESSED_SET;
}

function mineralSet() {
    if (!BASE_MINERALS_SET && typeof BASE_MINERALS !== 'undefined') BASE_MINERALS_SET = asSet(BASE_MINERALS);
    return BASE_MINERALS_SET;
}

// Storage + terminal + factory + labs. Never room.store(): that walks every
// creep and dropped pile, and the first terminal/hub of the shuffle paid
// that scan on all 25 rooms (~76 ledger / ~80 hub manager).
function structureTypesFilled(room) {
    const byType = room && room._structuresByType;
    return !!(byType && byType._allFilled && room._structuresByType_ts === Game.time);
}

function warehouseBag(room, budgetFn) {
    if (!room) return null;
    const filled = structureTypesFilled(room);
    if (room._whBagTick === Game.time && room._whBag && !room._whPending) {
        if (room._whBagFull || !filled) return room._whBag;
        addFactoryLabs(room, room._whBag);
        room._whBagFull = true;
        return room._whBag;
    }
    const bag = (room._whBagTick === Game.time && room._whBag) ? room._whBag : Object.create(null);
    let step = (room._whBagTick === Game.time && room._whStep) || 0;
    if (step < 1) {
        if (room.storage) addStore(bag, room.storage.store);
        room._whBag = bag;
        room._whBagTick = Game.time;
        room._whStep = 1;
        room._whPending = true;
        if (budgetFn && budgetFn()) return null;
        step = 1;
    }
    if (step < 2) {
        if (room.terminal) addStore(bag, room.terminal.store);
        room._whBag = bag;
        room._whBagTick = Game.time;
        room._whStep = 2;
        if (budgetFn && budgetFn()) return null;
        step = 2;
    }
    // factory/labs getters FIND_STRUCTURES. A cold walk of all 26 rooms from
    // hubManager.planWarehouseTask billed 40–80 as hm. Skip until this room
    // already grouped structures this tick. Storage+terminal still cache.
    if (filled) {
        addFactoryLabs(room, bag);
        room._whBagFull = true;
    } else {
        room._whBagFull = false;
    }
    room._whBag = bag;
    room._whBagTick = Game.time;
    room._whPending = false;
    room._whStep = 0;
    return bag;
}

function addStore(bag, store) {
    if (!store) return;
    // Live keys only. RESOURCES_ALL is ~109 entries, most of them zero in any
    // given store; walking it on every storage/terminal/factory/lab bag build
    // was ledger.inv.walk 37.9 and fc.dc 49.8. A Screeps Store enumerates
    // non-zero resources; skip non-numeric values (getCapacity and friends).
    for (const key in store) {
        const amt = store[key];
        if (typeof amt !== 'number' || !amt) continue;
        bag[key] = (bag[key] || 0) + amt;
    }
}

function addFactoryLabs(room, bag) {
    if (room.factory) addStore(bag, room.factory.store);
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) addStore(bag, labs[i].store);
}

function warehouseAmount(room, resource) {
    if (!room || !resource) return 0;
    const bag = warehouseBag(room);
    return (bag && bag[resource]) || 0;
}

let empireWhTick = -1;
let empireWhBag = null;

function warehouseEmpireBag() {
    if (empireWhTick === Game.time) return empireWhBag;
    empireWhTick = Game.time;
    const bag = Object.create(null);
    const rooms = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < rooms.length; i++) {
        const room = Game.rooms[rooms[i]];
        if (!room) continue;
        const local = warehouseBag(room);
        if (!local) continue;
        for (const res in local) {
            bag[res] = (bag[res] || 0) + local[res];
        }
    }
    empireWhBag = bag;
    return bag;
}

function warehouseEmpireAmount(resource) {
    if (!resource) return 0;
    const bag = warehouseEmpireBag();
    return (bag && bag[resource]) || 0;
}

let upgradePrefTick = -1;
let upgradePref = null;

function isHubRoom(room) {
    return !!(room && Memory._banker && Memory._banker.marketHub === room.name);
}

let combatT3Set = null;

function combatT3BoostSet() {
    if (combatT3Set) return combatT3Set;
    combatT3Set = new Set();
    if (typeof BOOST_USE === 'undefined' || !BOOST_USE) return combatT3Set;
    for (let i = 0; i < COMBAT_BOOST_TYPES.length; i++) {
        const tiers = BOOST_USE[COMBAT_BOOST_TYPES[i]];
        if (tiers && tiers[0]) combatT3Set.add(tiers[0]);
    }
    return combatT3Set;
}

function isCombatT3Boost(resource) {
    return !!(resource && combatT3BoostSet().has(resource));
}

// Two full waves. The export floor and the launch-room keep sit on this,
// clamped to a 3k–10k working pile. The old 50k–100k BOOST_AMOUNT figure is
// no longer a per-launch-room lock. Cached: wave sizes do not change at runtime.
const COMBAT_EXPORT_WAVES = 2;
let combatWaveStock = null;

function combatWorkingStock(resource) {
    if (!isCombatT3Boost(resource)) return 0;
    if (!combatWaveStock) {
        let plan = null;
        try {
            plan = require('siegeReserve');
        } catch (e) {
            plan = null;
        }
        if (!plan || !plan.waveNeed) return 0;
        const stock = Object.create(null);
        const bags = [plan.waveNeed('ranged', 4), plan.waveNeed('melee', 4), plan.waveNeed('dismantle', 4)];
        for (let i = 0; i < bags.length; i++) {
            const bag = bags[i] || {};
            for (const res in bag) {
                const amt = (bag[res] || 0) * COMBAT_EXPORT_WAVES;
                if (amt > (stock[res] || 0)) stock[res] = amt;
            }
        }
        combatWaveStock = stock;
    }
    return combatWaveStock[resource] || 0;
}

// 3k–10k. Two heal waves (4000) stay put; smaller combat waves rise to 3000.
function combatLocalKeep(resource) {
    const stock = combatWorkingStock(resource);
    if (!(stock > 0)) return 0;
    try {
        return require('module.reactionPlan').localCombatKeep(stock);
    } catch (e) {
        return stock;
    }
}

let bufferTick = -1;
let bufferName = undefined;

// The market hub holds the empire combat buffer. With no hub, one core does.
function combatBufferRoom() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (bufferTick === now) return bufferName;
    bufferTick = now;
    const hub = typeof Memory !== 'undefined' && Memory._banker && Memory._banker.marketHub;
    if (hub) {
        bufferName = hub;
        return hub;
    }
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let pick = null;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!isCoreRoom(name)) continue;
        if (!pick || name < pick) pick = name;
    }
    bufferName = pick;
    return pick;
}

function combatGlobalKeep(resource) {
    try {
        return require('module.reactionGovernor').setpoint(resource) || 0;
    } catch (e) {
        return 0;
    }
}

function precursorInDemand(resource) {
    try {
        return require('module.reactionGovernor').intermediateInDemand(resource);
    } catch (e) {
        return false;
    }
}

/**
 * Export floor for combat T3 on a launch room. Working stock, or the live
 * lab / boost reservation when that is higher, so a room mid-boost is not
 * stripped. A fresh siege hold elsewhere is the fast lane: send down to the
 * operational floor only.
 */
function combatExportFloor(room, resource) {
    const protect = getOperationalProtectAmount(room, resource) || 0;
    try {
        if (room && require('siegeReserve').reservedElsewhere(room.name, resource)) return protect;
    } catch (e) { /* reservation optional */
    }
    return Math.max(combatLocalKeep(resource), protect);
}

function roomOnDefense(room) {
    if (!room) return false;
    if (room.memory && room.memory.dangerousAttack) return true;
    if (room.hostileCreeps && room.hostileCreeps.length) return true;
    return false;
}

// What this room keeps while it is the one shooting. A live lab or boost
// claim always stays. An attacked room also keeps its local combat stock.
// A quiet hub does not: scarce T3 has to be able to leave the global shelf.
function combatDefenseReserve(room, resource) {
    const protect = getOperationalProtectAmount(room, resource) || 0;
    if (!isCombatT3Boost(resource) || !roomOnDefense(room)) return protect;
    return Math.max(protect, combatLocalKeep(resource));
}

function isCombatBufferRoom(room) {
    return !!(room && room.name && room.name === combatBufferRoom());
}

function isUpgradeBoost(resource) {
    return !!(typeof BOOST_USE !== 'undefined' && BOOST_USE && BOOST_USE.upgrade
        && BOOST_USE.upgrade.includes(resource));
}

function roomEnergyOk(room, minState) {
    if (room._energyStateTick === Game.time && room._energyStateCached != null) {
        return room._energyStateCached >= minState;
    }
    if (room._usableEnergyTick === Game.time && room._usableEnergyState != null) {
        return room._usableEnergyState >= minState;
    }
    const energy = warehouseAmount(room, RESOURCE_ENERGY);
    if (minState <= 1) return energy > 0;
    let target = 0;
    try {
        target = require('module.colonyProfile').rawEnergyTarget(room) || 0;
    } catch (e) {
        target = 0;
    }
    if (!(target > 0)) return true;
    if (minState >= 3) return energy > target * 1.5;
    return energy >= target;
}

function roomCanUseUpgradeBoosts(room) {
    if (!room || !room.terminal) return false;
    if (room.level < 6) return false;
    if (!roomEnergyOk(room, 1)) return false;
    if (room.level === 8 && !roomEnergyOk(room, 2)) return false;
    return true;
}

function preferredUpgradeBoost() {
    if (upgradePrefTick === Game.time) return upgradePref;
    upgradePrefTick = Game.time;
    upgradePref = null;
    if (typeof BOOST_USE === 'undefined' || !BOOST_USE || !BOOST_USE.upgrade) return null;
    for (let i = 0; i < BOOST_USE.upgrade.length; i++) {
        const t = BOOST_USE.upgrade[i];
        if ((warehouseEmpireAmount(t) || 0) >= UPGRADE_BOOST_WORKING_STOCK) {
            upgradePref = t;
            return t;
        }
    }
    upgradePref = BOOST_USE.upgrade[0];
    return upgradePref;
}

function getRoomUpgradeBoostNeed(room, resource) {
    if (!isUpgradeBoost(resource) || !roomCanUseUpgradeBoosts(room)) return 0;
    const tiers = BOOST_USE.upgrade;
    let haveAll = 0;
    for (let i = 0; i < tiers.length; i++) haveAll += warehouseAmount(room, tiers[i]);
    const haveThis = warehouseAmount(room, resource);
    if (haveAll >= UPGRADE_BOOST_WORKING_STOCK) {
        return haveThis > 0 ? Math.min(haveThis, UPGRADE_BOOST_WORKING_STOCK) : 0;
    }
    if (haveThis > 0) return UPGRADE_BOOST_WORKING_STOCK;
    return resource === preferredUpgradeBoost() ? UPGRADE_BOOST_WORKING_STOCK : 0;
}

/**
 * What this room actually needs on hand: lab reaction inputs, reserved
 * boost labs, and a small upgrader working stock. Not the empire stockpile.
 */
let labRoleApi = null;
let labRoleMissing = false;
function standingNeedOf(room) {
    if (labRoleMissing) return null;
    if (!labRoleApi) {
        try {
            labRoleApi = require('module.labRole');
        } catch (e) {
            labRoleMissing = true;
            return null;
        }
    }
    return labRoleApi.standingNeed(room);
}

function getRoomOperationalNeed(room, resource) {
    if (!room || !resource) return 0;
    let need = 0;
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const mem = labs[i].memory;
        if (!mem) continue;
        // A lab need is one fill, not a full reaction batch.
        if (mem.itemNeeded === resource) need = Math.max(need, BASE_MINERAL_KEEP);
        if (mem.neededBoost === resource) need = Math.max(need, mem.amount || 0);
    }
    if (isUpgradeBoost(resource)) {
        need = Math.max(need, getRoomUpgradeBoostNeed(room, resource));
    }
    const standing = standingNeedOf(room);
    if (standing && standing[resource]) need = Math.max(need, standing[resource]);
    return need;
}

/**
 * Floor a room may export down to when filling another room's operational
 * boost/lab need. Does not include hub BOOST_AMOUNT stockpile keep.
 */
function getOperationalProtectAmount(room, resource) {
    if (resource === RESOURCE_POWER) return powerKeepAmount(room);
    if (!room || resource === RESOURCE_OPS || resource === RESOURCE_ENERGY) {
        return 0;
    }
    let protect = getRoomOperationalNeed(room, resource);
    if (room.memory.neededCommodity === resource) {
        protect = Math.max(protect, REACTION_AMOUNT);
    }
    if (room.memory.commodityProduction) {
        const comm = COMMODITIES[room.memory.commodityProduction];
        if (comm && comm.components && comm.components[resource]) {
            // A sole-source room protects only its working stock of its own
            // mineral; other recipe components keep the full reaction amount.
            const own = !!room.mineral && room.mineral.mineralType === resource;
            protect = Math.max(protect, own ? SELF_MINERAL_KEEP : REACTION_AMOUNT);
        }
    }
    return protect;
}

function roomUsesResource(room, resource) {
    if (!room || !resource) return false;
    if (room.memory.producingBoost === resource) return true;
    if (room.memory.neededCommodity === resource) return true;
    if (resource === RESOURCE_GHODIUM && room.nuker) return true;
    if (room.memory.commodityProduction) {
        const comm = COMMODITIES[room.memory.commodityProduction];
        if (comm && comm.components && comm.components[resource]) return true;
    }
    for (const lab of room.labs || []) {
        if (lab.memory?.itemNeeded === resource) return true;
        if (lab.memory?.neededBoost === resource) return true;
    }
    return false;
}

function getRoomKeepAmount(room, resource) {
    if (room && resource) {
        if (!room._keepAmt || room._keepAmtTick !== Game.time) {
            room._keepAmt = Object.create(null);
            room._keepAmtTick = Game.time;
        }
        if (room._keepAmt[resource] !== undefined) return room._keepAmt[resource];
    }
    let amount = computeRoomKeepAmount(room, resource);
    if (room && resource) {
        try {
            const plan = require('siegeReserve');
            const extra = plan.keepAmount(room.name, resource);
            if (extra > amount) amount = extra;
            // The spawn room pulls a working stock even when it is not a
            // launch pad and no fresh hold has raised keep yet.
            const staging = plan.stagingStockNeed(room.name, resource);
            if (staging > amount) amount = staging;
        } catch (e) { /* reservation optional */
        }
    }
    if (room && resource) room._keepAmt[resource] = amount;
    return amount;
}

/**
 * Add this room's keep amounts into `demand`. Only resources the room can
 * actually keep — the old cartesian (every tracked resource × every colony)
 * rebuilt keep for ~80 types in 25 rooms and billed ~40 as tm.
 */
const keepStats = {addCalls: 0};

function resetKeepStats() {
    keepStats.addCalls = 0;
}

function roomDemandSignature(room) {
    if (!room) return '';
    const labs = room.labs || [];
    let lab = '';
    for (let i = 0; i < labs.length; i++) {
        const mem = labs[i] && labs[i].memory;
        if (!mem) continue;
        lab += (mem.itemNeeded || '') + ':' + (mem.neededBoost || '') + ':' + (mem.amount || 0) + ',';
    }
    let siege = '';
    try {
        const plan = require('siegeReserve');
        const reserved = plan.keepFor(room.name);
        if (reserved) {
            const keys = Object.keys(reserved).sort();
            for (let i = 0; i < keys.length; i++) siege += keys[i] + ':' + reserved[keys[i]] + ',';
        }
        siege += plan.roomIsStaging(room.name) ? '1' : '0';
    } catch (e) { /* optional */ }
    const mem = room.memory || {};
    let role = '';
    try { role = require('module.colonyProfile').getColonyRole(room); } catch (e) { role = ''; }
    return [
        role,
        (typeof Memory !== 'undefined' && Memory._banker && Memory._banker.marketHub === room.name) ? 1 : 0,
        lab,
        mem.neededCommodity || '',
        mem.producingBoost || '',
        mem.commodityProduction || '',
        room.factory ? 1 : 0,
        (room.mineral && room.mineral.mineralType) || '',
        siege,
    ].join('|');
}

function addRoomKeepDemand(room, demand, resourceSet) {
    keepStats.addCalls++;
    if (!room || !demand) return;
    const add = (res) => {
        if (!res || (resourceSet && !resourceSet.has(res))) return;
        const amt = getRoomKeepAmount(room, res);
        if (amt) demand[res] = (demand[res] || 0) + amt;
    };

    add(RESOURCE_POWER);
    add(RESOURCE_BATTERY);
    try {
        const plan = require('siegeReserve');
        const reserved = plan.keepFor(room.name);
        if (reserved) {
            for (const res in reserved) add(res);
        }
        if (plan.roomIsStaging(room.name)) {
            const t3 = combatT3BoostSet();
            for (const b of t3) add(b);
        }
    } catch (e) { /* reservation optional */
    }
    if (typeof IS_SEASON !== 'undefined' && IS_SEASON
        && typeof RESOURCE_THORIUM !== 'undefined') {
        add(RESOURCE_THORIUM);
    }

    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const mem = labs[i].memory;
        if (!mem) continue;
        if (mem.itemNeeded) add(mem.itemNeeded);
        if (mem.neededBoost) add(mem.neededBoost);
    }
    if (room.memory) {
        if (room.memory.neededCommodity) add(room.memory.neededCommodity);
        if (room.memory.producingBoost) add(room.memory.producingBoost);
        if (room.memory.commodityProduction) {
            add(room.memory.commodityProduction);
            const comm = COMMODITIES[room.memory.commodityProduction];
            if (comm && comm.components) {
                for (const c in comm.components) add(c);
            }
        }
    }
    if (room.mineral) add(room.mineral.mineralType);

    const standing = standingNeedOf(room);
    if (standing) {
        for (const res in standing) add(res);
        if (roomCanUseUpgradeBoosts(room) && typeof BOOST_USE !== 'undefined'
            && BOOST_USE && BOOST_USE.upgrade) {
            for (let i = 0; i < BOOST_USE.upgrade.length; i++) add(BOOST_USE.upgrade[i]);
        }
        if (room.factory) {
            const compressed = compressedSet();
            if (compressed) {
                for (const c of compressed) add(c);
            }
        }
        return;
    }

    const hubOrCore = isHubRoom(room) || isCoreRoom(room);
    if (hubOrCore) {
        const boosts = boostSet();
        if (boosts) {
            for (const b of boosts) add(b);
        }
        const minerals = mineralSet();
        if (minerals) {
            for (const m of minerals) add(m);
        }
    } else if (isLaunchRoom(room)) {
        const t3 = combatT3BoostSet();
        for (const b of t3) add(b);
        const minerals = mineralSet();
        if (minerals && room.terminal) {
            for (const m of minerals) {
                if (roomUsesResource(room, m)) add(m);
            }
        }
        if (roomCanUseUpgradeBoosts(room) && typeof BOOST_USE !== 'undefined'
            && BOOST_USE && BOOST_USE.upgrade) {
            for (let i = 0; i < BOOST_USE.upgrade.length; i++) add(BOOST_USE.upgrade[i]);
        }
    } else {
        const minerals = mineralSet();
        if (minerals && room.terminal) {
            for (const m of minerals) {
                if (roomUsesResource(room, m)) add(m);
            }
        }
        if (roomCanUseUpgradeBoosts(room) && typeof BOOST_USE !== 'undefined'
            && BOOST_USE && BOOST_USE.upgrade) {
            for (let i = 0; i < BOOST_USE.upgrade.length; i++) add(BOOST_USE.upgrade[i]);
        }
    }

    if (room.factory) {
        const compressed = compressedSet();
        if (compressed) {
            for (const c of compressed) add(c);
        }
    }
}

// Compounds that some lab room is waiting on. Rebuilt at most every
// OPEN_NEED_TTL ticks by one walk of MY_ROOMS, so the core/hub shelf check
// adds no per-call room scans.
const OPEN_NEED_TTL = 20;
let openNeedTick = -Infinity;
let openNeedMap = null;

function openLabNeedMap() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (openNeedMap && now - openNeedTick < OPEN_NEED_TTL) return openNeedMap;
    const map = Object.create(null);
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        const labs = room && room.labs;
        if (!labs) continue;
        const seen = Object.create(null);
        for (let j = 0; j < labs.length; j++) {
            const need = labs[j].memory && labs[j].memory.itemNeeded;
            if (!need || seen[need]) continue;
            seen[need] = true;
            // A room already stocked above one fill is not waiting on this lab.
            if (warehouseAmount(room, need) >= BASE_MINERAL_KEEP) continue;
            (map[need] || (map[need] = [])).push(room.name);
        }
    }
    openNeedMap = map;
    openNeedTick = now;
    return map;
}

/** True when a room other than `room` has a lab waiting on this resource. */
function otherRoomNeedsLab(room, resource) {
    const list = openLabNeedMap()[resource];
    if (!list || !room) return false;
    for (let i = 0; i < list.length; i++) {
        if (list[i] !== room.name) return true;
    }
    return false;
}

function computeRoomKeepAmount(room, resource) {
    if (typeof IS_SEASON !== 'undefined' && IS_SEASON
        && typeof RESOURCE_THORIUM !== 'undefined' && resource === RESOURCE_THORIUM) {
        const {getFeederKeep} = require('module.season');
        return getFeederKeep(room && room.name);
    }
    if (resource === RESOURCE_POWER) return powerKeepAmount(room);
    if (resource === RESOURCE_OPS) return 0;
    if (resource === RESOURCE_ENERGY) return 0;
    const commodities = commoditySet();
    const compressed = compressedSet();
    if (commodities && commodities.has(resource) && !(compressed && compressed.has(resource))) {
        if (room.memory.neededCommodity === resource) return REACTION_AMOUNT;
        if (room.memory.commodityProduction) {
            const comm = COMMODITIES[room.memory.commodityProduction];
            if (comm && comm.components && comm.components[resource]) return REACTION_AMOUNT;
        }
        return 0;
    }
    const boosts = boostSet();
    if (boosts && boosts.has(resource)) {
        // Combat T3: a launch room keeps a 3k–10k working pile. One hub (or
        // one core) warehouses the empire setpoint. Other rooms keep only
        // what a lab or a boost reservation is using.
        if (isCombatT3Boost(resource)) {
            const local = combatLocalKeep(resource);
            if (local > 0 && room.name === combatBufferRoom()) {
                return Math.max(local, combatGlobalKeep(resource));
            }
            if ((isLaunchRoom(room) || isCoreRoom(room)) && local > 0) return local;
            return getRoomOperationalNeed(room, resource);
        }
        // An open T3 chain ships its intermediates. A core's BOOST_AMOUNT
        // shelf would pin the pile in the wrong room.
        if (precursorInDemand(resource)) return getRoomOperationalNeed(room, resource);
        if (isCoreRoom(room) || isHubRoom(room)) {
            // Another room has a lab waiting on this compound: ship the surplus
            // instead of pinning the global shelf here.
            if (otherRoomNeedsLab(room, resource)) return getRoomOperationalNeed(room, resource);
            return BOOST_AMOUNT(room, resource);
        }
        return getRoomOperationalNeed(room, resource);
    }
    if (resource === RESOURCE_BATTERY) return 1000;
    // Sole-source room: keep only a small working stock of its own mineral.
    if (room.memory.commodityProduction && room.mineral && room.mineral.mineralType === resource) return SELF_MINERAL_KEEP;
    const minerals = mineralSet();
    if (minerals && minerals.has(resource)) {
        if (!room.terminal) return 0;
        // Base minerals: one lab fill per hub/core/using room, not a 10k pile.
        if (isHubRoom(room) || isCoreRoom(room) || roomUsesResource(room, resource)) return BASE_MINERAL_KEEP;
        return 0;
    }
    if (compressed && compressed.has(resource)) {
        if (!room.factory) return 0;
        if (isCoreRoom(room) || isHubRoom(room)) return CORE_BAR_KEEP;
        return 1000;
    }
    return REACTION_AMOUNT;
}

function isStorageCapacityCritical(room) {
    return !!(room && room.storage && room.storage.store.getFreeCapacity() < STORAGE_CAPACITY * 0.1);
}

/**
 * Floor left in-room when evacuating under capacity pressure.
 * Storage critically full: drop generic keep (10k minerals / 50k boosts) so the
 * terminal can empty for the warehouse pile. Always protect active lab/boost work
 * and a send-energy buffer. Infinity = do not dump this resource.
 */
function getPressureProtectAmount(room, resource) {
    if (resource === RESOURCE_POWER) return powerKeepAmount(room);
    if (!room || resource === RESOURCE_OPS) return Infinity;

    const storageCritical = isStorageCapacityCritical(room);

    if (resource === RESOURCE_ENERGY) {
        if (!roomEnergyOk(room, 2)) return Infinity;
        const buffer = typeof TERMINAL_ENERGY_BUFFER !== 'undefined' ? TERMINAL_ENERGY_BUFFER : 15000;
        if (storageCritical) return buffer;
        const storageReserve = typeof STORAGE_ENERGY_RESERVE !== 'undefined' ? STORAGE_ENERGY_RESERVE : 25000;
        return storageReserve + buffer;
    }

    let protect = getOperationalProtectAmount(room, resource);
    if (room.memory.producingBoost === resource) {
        protect = Math.max(protect, BOOST_AMOUNT(room, resource));
    }

    if (!storageCritical) {
        protect = Math.max(protect, getRoomKeepAmount(room, resource) || 0);
    }
    return protect;
}

function empireHasSpareBoost(resource, minAmount = 100) {
    if (!resource || typeof MY_ROOMS === 'undefined') return false;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const room = Game.rooms[MY_ROOMS[i]];
        if (!room) continue;
        const spare = warehouseAmount(room, resource) - getOperationalProtectAmount(room, resource);
        if (spare >= minAmount) return true;
    }
    return false;
}

module.exports = {
    UPGRADE_BOOST_WORKING_STOCK,
    boostSet,
    compressedSet,
    mineralSet,
    warehouseBag,
    warehouseAmount,
    warehouseEmpireBag,
    warehouseEmpireAmount,
    getRoomKeepAmount,
    addRoomKeepDemand,
    roomDemandSignature,
    keepStats,
    resetKeepStats,
    getPressureProtectAmount,
    getOperationalProtectAmount,
    getRoomOperationalNeed,
    getRoomUpgradeBoostNeed,
    empireHasSpareBoost,
    isStorageCapacityCritical,
    isHubRoom,
    isCombatT3Boost,
    combatWorkingStock,
    combatLocalKeep,
    combatExportFloor,
    combatDefenseReserve,
    isCombatBufferRoom,
    roomUsesResource,
};
