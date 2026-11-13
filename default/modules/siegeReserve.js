/*
 * One staging room holds a siege wave's T3 before that wave is queued.
 * Terminal keep demand pulls the minerals. A second destination waits.
 * The staging room is the op's assignedRoom when it has one: that is where
 * the wave spawns and boosts. Holders stage reserved T3 into their terminal
 * and may send it below their own launch keep until the staging room covers.
 *
 * Heal T3 (XLHO2) under one wave (2000) is made before other lab goals,
 * and its feedstock (X, LO) is not surplus-sold while that is true.
 * LHO2 is made first when T3 is stocked but the precursor is under a wave.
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

function healLabTarget(xlho2, lho2) {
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
    if (xl == null) return false;
    return holdHealFeed(resource, xl);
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
    healLabTarget: healLabTarget,
    holdHealFeed: holdHealFeed,
    blockHealFeedSale: blockHealFeedSale,
};
