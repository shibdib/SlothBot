/*
 * One staging room holds a siege wave's T3 before that wave is queued.
 * Terminal keep demand pulls the minerals. A second destination waits.
 * The staging room is the op's assignedRoom when it has one: that is where
 * the wave spawns and boosts. Holders stage reserved T3 into their terminal
 * and may send it below their own launch keep until the staging room covers.
 *
 * Heal T3 (XLHO2) under one wave (2000) is made before other lab goals.
 * The wave is the staging / assigned room's stock when that room is known,
 * not only the empire sum. A staging room that already holds T3 but not
 * LHO2 makes the precursor. LHO2 is also the target when the caller says
 * the XLHO2 reaction still needs that reagent cooked locally.
 * Feedstock (X, LO) is not surplus-sold while empire heal T3 is under a wave.
 * Tough, move, ranged, and the other combat chains keep G, O, H, L, K, Z, X
 * and their intermediates while a launch or staging room is in a wave or
 * still short of that wave, even after the empire total passes 2000.
 */

'use strict';

const HEAL_WAVE = 2000;
const HOLD_TICKS = 3000;
const WAVE = {tough: 1000, heal: 2000, attack: 1000, ranged_attack: 1000, work: 1000, move: 1500};
const MELEE = ['tough', 'heal', 'attack', 'move'];
const RANGED = ['tough', 'heal', 'ranged_attack', 'move'];
const DISMANTLE = ['tough', 'heal', 'work', 'move'];
const T3 = {
    tough: 'XGHO2',
    heal: 'XLHO2',
    attack: 'XUH2O',
    ranged_attack: 'XKHO2',
    work: 'XZH2O',
    move: 'XZHO2',
};

function waveNeed(loadout, waitFor) {
    const parts = loadout === 'melee' ? MELEE : (loadout === 'dismantle' ? DISMANTLE : RANGED);
    const scale = Math.max(1, waitFor || 1) / 4;
    const need = {};
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const amt = Math.ceil((WAVE[part] || 0) * scale);
        if (amt > 0) need[T3[part]] = amt;
    }
    return need;
}

function roomCovers(stocks, need) {
    const bag = stocks || {};
    for (const res in need) {
        if ((bag[res] || 0) < need[res]) return false;
    }
    return true;
}

function pickRoom(rooms, need, stocksOf) {
    let best = null;
    let bestScore = Infinity;
    const list = rooms || [];
    for (let i = 0; i < list.length; i++) {
        const room = list[i];
        if (!room || !room.name) continue;
        const stocks = stocksOf ? stocksOf(room.name) : null;
        const covers = roomCovers(stocks, need) ? 0 : 1;
        const score = covers * 1000 + (room.launch ? 0 : 100) + (room.dist || 0);
        if (score < bestScore || (score === bestScore && best && room.name < best.name)) {
            bestScore = score;
            best = room;
        }
    }
    return best;
}

function holdFresh(hold, now) {
    return !!(hold && hold.dest && hold.room && (now || 0) - (hold.tick || 0) < HOLD_TICKS);
}

function decide(input) {
    const now = (input && input.now) || 0;
    const dest = input && input.dest;
    const need = waveNeed(input && input.loadout, input && input.waitFor);
    const hold = input && input.hold;
    const fresh = holdFresh(hold, now);
    if (!dest) return {hold: fresh ? hold : null, queue: false, reason: 'no dest'};
    if (fresh && hold.dest !== dest) return {hold: hold, queue: false, reason: 'busy'};

    let room = fresh && hold.dest === dest ? hold.room : null;
    // The wave spawns in the op's assigned room. A hold anywhere else never
    // reaches the labs that boost it.
    if (input.spawnRoom) room = input.spawnRoom;
    if (!room) {
        const picked = pickRoom(input.rooms, need, input.stocksOf);
        room = picked && picked.name;
    }
    if (!room) return {hold: null, queue: false, reason: 'no room'};

    const same = fresh && hold.dest === dest && hold.room === room;
    const next = {room: room, dest: dest, tick: same ? hold.tick : now, need: need};
    const stocks = input.stocksOf ? input.stocksOf(room) : null;
    if (roomCovers(stocks, need)) return {hold: next, queue: true, reason: 'ready'};
    return {hold: next, queue: false, reason: 'pull'};
}

function needSame(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (const k in a) if (a[k] !== b[k]) return false;
    for (const k in b) if (a[k] !== b[k]) return false;
    return true;
}

function readHold() {
    if (typeof Memory === 'undefined' || !Memory._boostHold) return null;
    return Memory._boostHold;
}

function publish(next) {
    if (typeof Memory === 'undefined') return;
    const cur = Memory._boostHold;
    if (!next) {
        if (cur) delete Memory._boostHold;
        return;
    }
    if (cur && cur.room === next.room && cur.dest === next.dest && cur.tick === next.tick && needSame(cur.need, next.need)) return;
    Memory._boostHold = {room: next.room, dest: next.dest, tick: next.tick, need: next.need};
}

function stocksOf(name) {
    if (!name || typeof Game === 'undefined' || !Game.rooms) return {};
    const room = Game.rooms[name];
    if (!room) return {};
    try {
        return require('termKeep').warehouseBag(room) || {};
    } catch (e) {
        return {};
    }
}

function stagingOk(room) {
    if (!room || !room.terminal) return false;
    if (room.controller && !room.controller.my) return false;
    const level = room.level || (room.controller && room.controller.level) || 0;
    return level >= 6;
}

function spawnRoomFor(dest) {
    if (!dest || typeof Memory === 'undefined' || typeof Game === 'undefined' || !Game.rooms) return null;
    const op = (Memory.targetRooms && Memory.targetRooms[dest])
        || (Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest]);
    const name = op && op.assignedRoom;
    if (!name) return null;
    return stagingOk(Game.rooms[name]) ? name : null;
}

function listRooms(dest) {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let launchOf = null;
    const out = [];
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[name];
        if (!room || !room.terminal) continue;
        const level = room.level || (room.controller && room.controller.level) || 0;
        if (level < 6) continue;
        if (!launchOf) {
            try {
                launchOf = require('module.colonyProfile').isLaunchRoom;
            } catch (e) {
                launchOf = function () { return false; };
            }
        }
        out.push({
            name: name,
            launch: launchOf(room) ? 1 : 0,
            dist: (typeof Game !== 'undefined' && Game.map)
                ? Game.map.getRoomLinearDistance(name, dest)
                : 0,
        });
    }
    return out;
}

function readyToQueue(dest, loadout, waitFor) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const hold = readHold();
    const fresh = holdFresh(hold, now) && hold.dest === dest;
    const decision = decide({
        dest: dest,
        loadout: loadout,
        waitFor: waitFor,
        now: now,
        hold: hold,
        rooms: fresh ? [] : listRooms(dest),
        spawnRoom: spawnRoomFor(dest),
        stocksOf: stocksOf,
    });
    publish(decision.hold);
    return !!decision.queue;
}

function keepFor(roomName) {
    const hold = readHold();
    if (!hold || hold.room !== roomName || !hold.need) return null;
    return hold.need;
}

function keepAmount(roomName, resource) {
    const need = keepFor(roomName);
    if (!need || !resource) return 0;
    return need[resource] || 0;
}

// The staging room still lacks part of a fresh hold. Other rooms may stage
// and send this resource below their own keep until it covers.
function reservedElsewhere(roomName, resource, now) {
    const hold = readHold();
    if (!roomName || !resource || !hold || !hold.need || hold.room === roomName) return false;
    const tick = now != null ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    if (!holdFresh(hold, tick)) return false;
    const need = hold.need[resource] || 0;
    if (!(need > 0)) return false;
    const have = stocksOf(hold.room)[resource] || 0;
    return have < need;
}

function clearHold(dest) {
    if (typeof Memory === 'undefined' || !Memory._boostHold) return;
    if (!dest || Memory._boostHold.dest === dest) delete Memory._boostHold;
}

function opNeedsBoosts(op) {
    if (!op || !op.assignedRoom) return false;
    return op.type === 'roomDenial' || op.type === 'stronghold';
}

let stagingTick = -2;
let stagingSet = null;

// Hold room, plus any live room-denial / stronghold spawn room.
// One walk per tick. Lab priority and terminal keep both read this.
function stagingRooms() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (stagingSet && stagingTick === now) return stagingSet;
    const set = Object.create(null);
    const hold = readHold();
    if (holdFresh(hold, now) && hold.room) set[hold.room] = 1;
    if (typeof Memory !== 'undefined') {
        const bags = [Memory.targetRooms, Memory.auxiliaryTargets];
        for (let b = 0; b < bags.length; b++) {
            const bag = bags[b];
            if (!bag) continue;
            for (const dest in bag) {
                const op = bag[dest];
                if (!opNeedsBoosts(op)) continue;
                set[op.assignedRoom] = 1;
            }
        }
    }
    stagingTick = now;
    stagingSet = set;
    return set;
}

function roomIsStaging(roomName) {
    return !!(roomName && stagingRooms()[roomName]);
}

function activeStagingRoom() {
    const set = stagingRooms();
    const hold = readHold();
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (holdFresh(hold, now) && hold.room && set[hold.room]) return hold.room;
    for (const name in set) return name;
    return null;
}

// Spawn room for this destination: its assignedRoom, else a hold aimed here.
function stagingRoomFor(dest) {
    const pinned = spawnRoomFor(dest);
    if (pinned) return pinned;
    const hold = readHold();
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (dest && holdFresh(hold, now) && hold.dest === dest) return hold.room;
    return null;
}

function stagingStockNeed(roomName, resource) {
    if (!roomIsStaging(roomName) || !resource) return 0;
    try {
        return require('termKeep').combatWorkingStock(resource) || 0;
    } catch (e) {
        return 0;
    }
}

function namedResource(key, fallback) {
    if (typeof global !== 'undefined' && global[key]) return global[key];
    return fallback;
}

// Heal, tough, ranged, attack, move, dismantle. Ahead of upgrade.
function combatLeadList() {
    return [
        namedResource('RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE', 'XLHO2'),
        namedResource('RESOURCE_CATALYZED_GHODIUM_ALKALIDE', 'XGHO2'),
        namedResource('RESOURCE_CATALYZED_KEANIUM_ALKALIDE', 'XKHO2'),
        namedResource('RESOURCE_CATALYZED_UTRIUM_ACID', 'XUH2O'),
        namedResource('RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE', 'XZHO2'),
        namedResource('RESOURCE_CATALYZED_ZYNTHIUM_ACID', 'XZH2O'),
    ];
}

function combatPriorityActive(now) {
    if (typeof HOSTILES !== 'undefined' && HOSTILES && HOSTILES.length) return true;
    const tick = now != null ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    return holdFresh(readHold(), tick);
}

function orderLabPriority(list, combatFirst) {
    const base = list || [];
    if (!combatFirst) return base.slice();
    const seen = Object.create(null);
    const out = [];
    const lead = combatLeadList();
    for (let i = 0; i < lead.length; i++) {
        const name = lead[i];
        if (!name || seen[name]) continue;
        seen[name] = 1;
        out.push(name);
    }
    for (let i = 0; i < base.length; i++) {
        const name = base[i];
        if (!name || seen[name]) continue;
        seen[name] = 1;
        out.push(name);
    }
    return out;
}

/**
 * Which heal compound to force, or null.
 * xlho2 / lho2 are empire totals. roomStock, when passed, is the staging
 * room: {xlho2, lho2, needsPrecursor}. A dry staging room still forces the
 * chain after the empire already holds a wave.
 */
function healLabTarget(xlho2, lho2, roomStock) {
    const room = roomStock && typeof roomStock === 'object' ? roomStock : null;
    if (room) {
        const roomXl = room.xlho2 || 0;
        const roomLh = room.lho2 || 0;
        if (roomXl < HEAL_WAVE) {
            // T3 is the product, unless this cook still has to make LHO2.
            if (room.needsPrecursor && roomLh < HEAL_WAVE) return 'LHO2';
            return 'XLHO2';
        }
        if (roomLh < HEAL_WAVE) return 'LHO2';
    }
    if ((xlho2 || 0) < HEAL_WAVE) return 'XLHO2';
    if ((lho2 || 0) < HEAL_WAVE) return 'LHO2';
    return null;
}

function holdHealFeed(resource, xlho2) {
    if ((xlho2 || 0) >= HEAL_WAVE) return false;
    return resource === 'X' || resource === 'LO';
}

let xlTick = -1;
let xlAmt = 0;

function empireHealT3() {
    if (typeof Game !== 'undefined' && xlTick === Game.time) return xlAmt;
    if (typeof getResourceTotal !== 'function'
        || typeof RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE === 'undefined') return null;
    try {
        xlAmt = getResourceTotal(RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE) || 0;
    } catch (e) {
        return null;
    }
    if (typeof Game !== 'undefined') xlTick = Game.time;
    return xlAmt;
}

function blockHealFeedSale(resource) {
    const xl = empireHealT3();
    if (xl != null && holdHealFeed(resource, xl)) return true;
    return !!feedstockSaleSet()[resource];
}

function waveAmount(resource) {
    if (!resource) return 0;
    const heal = namedResource('RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE', 'XLHO2');
    if (resource === heal) return HEAL_WAVE;
    for (const part in T3) {
        if (resource === T3[part]) return WAVE[part] || 0;
    }
    return 0;
}

function combatRoots() {
    const lead = combatLeadList();
    return lead.length ? lead : [
        T3.tough, T3.heal, T3.ranged_attack, T3.attack, T3.move, T3.work,
    ];
}

let feedTick = -2;
let feedSet = null;

// One walk per tick. Sale checks are a set lookup, not a chain walk each.
function feedstockSaleSet() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (feedSet && feedTick === now) return feedSet;
    feedTick = now;
    feedSet = Object.create(null);
    const components = typeof BOOST_COMPONENTS !== 'undefined' ? BOOST_COMPONENTS : null;
    if (!components || typeof Game === 'undefined' || !Game.rooms) return feedSet;
    let plan = null;
    try {
        plan = require('module.reactionPlan');
    } catch (e) {
        return feedSet;
    }
    const rooms = feedRooms();
    const roots = combatRoots();
    for (let i = 0; i < rooms.length; i++) {
        const row = rooms[i];
        if (row.underWave) {
            for (let r = 0; r < roots.length; r++) {
                plan.markChainReagents(feedSet, components, roots[r]);
            }
        }
        const short = row.short;
        if (!short) continue;
        for (const boost in short) {
            if (short[boost]) plan.markChainReagents(feedSet, components, boost);
        }
    }
    return feedSet;
}

function roomIsLaunch(room) {
    if (!room) return false;
    if (room.memory && room.memory.forceRole === 'launch') return true;
    try {
        return require('module.colonyProfile').isLaunchRoom(room);
    } catch (e) {
        return false;
    }
}

function feedRooms() {
    const staging = stagingRooms();
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const rows = [];
    let bagOf = null;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const room = Game.rooms[name];
        if (!room) continue;
        const underWave = !!staging[name];
        const launch = roomIsLaunch(room);
        if (!underWave && !launch) continue;
        if (!bagOf) {
            try {
                bagOf = require('termKeep').warehouseAmount;
            } catch (e) {
                bagOf = function () { return 0; };
            }
        }
        const short = Object.create(null);
        let anyShort = false;
        const roots = combatRoots();
        for (let r = 0; r < roots.length; r++) {
            const boost = roots[r];
            const need = waveAmount(boost);
            if (!(need > 0)) continue;
            if ((bagOf(room, boost) || 0) < need) {
                short[boost] = 1;
                anyShort = 1;
            }
        }
        if (!underWave && !anyShort) continue;
        rows.push({
            role: launch ? 'launch' : 'staging',
            underWave: underWave,
            short: anyShort ? short : null,
        });
    }
    return rows;
}

let nukeTick = -2;
let nukeState = null;

// Loose G (storage, terminal, labs) and how much nuker space is still empty.
function nukerGhodiumState() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (nukeState && nukeTick === now) return nukeState;
    nukeTick = now;
    const g = namedResource('RESOURCE_GHODIUM', 'G');
    let onHand = 0;
    let unfilled = 0;
    try {
        onHand = require('termKeep').warehouseEmpireAmount(g) || 0;
    } catch (e) {
        onHand = 0;
    }
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        const nuker = room && room.nuker;
        if (!nuker || !nuker.store || typeof nuker.store.getFreeCapacity !== 'function') continue;
        const free = nuker.store.getFreeCapacity(g) || 0;
        if (free > 0) unfilled += free;
    }
    nukeState = {onHand: onHand, unfilled: unfilled};
    return nukeState;
}

function nukerPlan() {
    try {
        return require('module.reactionPlan');
    } catch (e) {
        return null;
    }
}

function nukerGhodiumShort() {
    const plan = nukerPlan();
    if (!plan) return false;
    const state = nukerGhodiumState();
    return plan.nukerGhodiumShort({
        unfilled: state.unfilled,
        onHand: state.onHand,
        batch: plan.NUKER_G_BATCH,
    });
}

function nukerGhodiumMeltBlocked() {
    const plan = nukerPlan();
    if (!plan) return false;
    return plan.nukerGhodiumMeltBlocked(nukerGhodiumState());
}

module.exports = {
    HEAL_WAVE: HEAL_WAVE,
    HOLD_TICKS: HOLD_TICKS,
    waveNeed: waveNeed,
    roomCovers: roomCovers,
    pickRoom: pickRoom,
    decide: decide,
    readyToQueue: readyToQueue,
    keepFor: keepFor,
    keepAmount: keepAmount,
    reservedElsewhere: reservedElsewhere,
    spawnRoomFor: spawnRoomFor,
    clearHold: clearHold,
    stagingRooms: stagingRooms,
    roomIsStaging: roomIsStaging,
    activeStagingRoom: activeStagingRoom,
    stagingRoomFor: stagingRoomFor,
    stagingStockNeed: stagingStockNeed,
    combatPriorityActive: combatPriorityActive,
    orderLabPriority: orderLabPriority,
    healLabTarget: healLabTarget,
    holdHealFeed: holdHealFeed,
    blockHealFeedSale: blockHealFeedSale,
    waveAmount: waveAmount,
    nukerGhodiumState: nukerGhodiumState,
    nukerGhodiumShort: nukerGhodiumShort,
    nukerGhodiumMeltBlocked: nukerGhodiumMeltBlocked,
};
