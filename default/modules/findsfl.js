/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * findsfl: same-tick single-flight for hauler search work.
 *
 * Room objects do not change while a tick is being decided (intents resolve
 * after every creep has run), so a pure read done for one hauler is valid for
 * every other hauler asking the same question this tick. Entries are dropped
 * the moment Game.time changes, and with no clock nothing is cached at all.
 *
 * Nothing here picks a target for a creep. Each caller still aims, claims and
 * withdraws on its own; only the read-only search is shared.
 */

'use strict';

let memoTick = -1;
let memo = Object.create(null);
let roomy = Object.create(null);

function tick() {
    return typeof Game !== 'undefined' && Game && typeof Game.time === 'number' ? Game.time : -1;
}

// Clears last tick's entries. False when there is no clock: never cache stale.
function sync() {
    const now = tick();
    if (now < 0) return false;
    if (memoTick !== now) {
        memoTick = now;
        memo = Object.create(null);
        roomy = Object.create(null);
    }
    return true;
}

/** Run fn once per key per tick. A null/undefined/false result is shared too. */
function once(key, fn) {
    if (!sync()) return fn();
    if (key in memo) return memo[key];
    const value = fn();
    memo[key] = value;
    return value;
}

/**
 * Everything energyWaitingAtAssignment reads: the pad, the harvester, the
 * stamped pickup tile, the room, and whether this creep is within 3 of the
 * harvester (the only creep-specific input).
 */
function waitKey(creep) {
    const mem = creep.memory || {};
    const other = mem.other || {};
    const harvester = other.harvester ? Game.getObjectById(other.harvester) : null;
    const room = creep.room;
    const near = !!(harvester && harvester.pos && room && harvester.pos.roomName === room.name
        && creep.pos.getRangeTo(harvester) <= 3);
    return ['ew', room && room.name, mem.containerID, other.harvester,
        other.pickupX, other.pickupY, near ? 1 : 0].join('|');
}

/** Everything pileAtAssignment reads: room, harvester, pickup tile, source. */
function pileKey(creep, other, harvester) {
    const room = creep.room;
    return ['pp', room && room.name, harvester ? harvester.id : '',
        other && other.pickupX, other && other.pickupY, other && other.source].join('|');
}

/**
 * Hauler locateEnergy found nothing in this room with `free` capacity.
 * Claims only grow within a tick, so anything with at least that much free
 * capacity (harder thresholds) finds nothing as well.
 */
function noteNoEnergy(room, free) {
    if (!room || typeof free !== 'number' || !sync()) return;
    const prev = roomy[room.name];
    if (prev === undefined || free < prev) roomy[room.name] = free;
}

function knownNoEnergy(room, free) {
    if (!room || typeof free !== 'number' || !sync()) return false;
    const floor = roomy[room.name];
    return floor !== undefined && free >= floor;
}

module.exports = {once, waitKey, pileKey, noteNoEnergy, knownNoEnergy};
