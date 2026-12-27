/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * A creep that throws is isolated by the colony and military loops. After a
 * short streak it used to be suicided. Overmind suspends work that is failing
 * instead of deleting the unit; this parks the creep for an exponential
 * cooldown and runs it again. Suicide or recycle happens only after several
 * cooldowns still throw.
 *
 * The decision helpers do not touch Game. The harness drives them directly.
 */

'use strict';

const ERRORS_BEFORE_PARK = 10;
const PARKS_BEFORE_RETIRE = 4;
const PARK_BASE_TICKS = 16;

const faults = Object.create(null);
// Thrown ticks handled since the last telemetry read. module.grafana drains it through takeFaultCount().
let faultTotal = 0;

function blank() {
    return {n: 0, parks: 0, until: 0};
}

function normalize(state) {
    if (!state) return blank();
    if (typeof state === 'number') return {n: state, parks: 0, until: 0};
    return {n: state.n || 0, parks: state.parks || 0, until: state.until || 0};
}

/**
 * One thrown tick.
 * skip: do not run the role while now <= until (the throw already happened).
 * log: first error, every fifth, and each park or retire. Not every parked tick.
 * retire: four cooldowns have already run and this throw is another failure.
 * A confirmed creep (parks > 0) parks again on the first throw after the cooldown,
 * so a tight loop does not pay for another ten exceptions.
 */
function noteCreepError(state, now, limit) {
    const streak = limit || ERRORS_BEFORE_PARK;
    const s = normalize(state);
    if (s.until && now <= s.until) {
        return {state: s, skip: true, log: false, retire: false, backoff: s.until - now};
    }
    s.until = 0;
    s.n += 1;
    const confirmed = s.parks > 0;
    if (!confirmed && s.n < streak) {
        return {state: s, skip: false, log: s.n === 1 || s.n % 5 === 0, retire: false};
    }
    s.n = 0;
    s.parks += 1;
    if (s.parks > PARKS_BEFORE_RETIRE) {
        return {state: null, skip: false, log: true, retire: true, parks: s.parks};
    }
    const backoff = PARK_BASE_TICKS << (s.parks - 1);
    s.until = now + backoff;
    return {state: s, skip: true, log: true, retire: false, backoff: backoff, parks: s.parks};
}

function parked(name, now) {
    const state = faults[name];
    return !!(state && state.until && now <= state.until);
}

function noteOk(name) {
    if (faults[name]) delete faults[name];
}

function prune(live) {
    if (!live) return;
    for (const name in faults) {
        if (!live[name]) delete faults[name];
    }
}

function roomLabel(creep) {
    if (!creep || !creep.room) return 'unknown';
    return typeof roomLink === 'function' ? roomLink(creep.room.name) : creep.room.name;
}

function retireFaultedCreep(creep) {
    if (!creep) return;
    const room = creep.room;
    const name = room && room.name;
    let owned = false;
    if (name) {
        if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has(name)) owned = true;
        else if (typeof MY_ROOMS !== 'undefined' && typeof MY_ROOMS.indexOf === 'function' && MY_ROOMS.indexOf(name) !== -1) {
            owned = true;
        }
    }
    if (owned && typeof creep.recycleCreep === 'function') {
        try {
            // Only this creep skips ahead of border checks. A normal recycle
            // still steps off an exit first.
            if (creep.memory) creep.memory._faultRetire = 1;
            if (creep.recycleCreep() !== false) return;
        } catch (e) { /* movement threw; suicide below */ }
    }
    if (creep.memory) delete creep.memory._faultRetire;
    try {
        if (typeof creep.suicide === 'function') creep.suicide();
    } catch (e) { /* already gone */ }
}

function currentTick() {
    return (typeof Game !== 'undefined' && Game && typeof Game.time === 'number') ? Game.time : 0;
}

function handleCreepFault(creep, error) {
    if (!creep) return null;
    faultTotal++;
    const now = currentTick();
    const result = noteCreepError(faults[creep.name], now);
    if (result.state) faults[creep.name] = result.state;
    else delete faults[creep.name];
    if (result.log && typeof log !== 'undefined' && log.e) {
        const where = roomLabel(creep);
        if (result.retire) {
            log.e(`${creep.name} terminated after repeated errors in ${where}`);
            if (error && error.stack) log.e(error.stack);
        } else if (result.backoff) {
            log.e(`${creep.name} parked ${result.backoff} ticks after repeated errors in ${where} (cooldown ${result.parks})`);
            if (error && error.stack) log.e(error.stack);
        } else {
            const n = result.state ? result.state.n : 0;
            log.e(`${creep.name} error in ${where} (${n}x): ${error && error.message || error}`);
            if (error && error.stack && log.d) log.d(error.stack);
        }
    }
    if (result.retire) retireFaultedCreep(creep);
    return result;
}

/** Thrown ticks handled since the last call. The telemetry read clears it. */
function takeFaultCount() {
    const n = faultTotal;
    faultTotal = 0;
    return n;
}

/** Creeps still parked at `now`. A read only; it does not change state. */
function countParked(now) {
    const at = (typeof now === 'number' && isFinite(now))
        ? now
        : currentTick();
    let n = 0;
    for (const name in faults) {
        if (parked(name, at)) n++;
    }
    return n;
}

module.exports = {
    ERRORS_BEFORE_PARK,
    PARKS_BEFORE_RETIRE,
    PARK_BASE_TICKS,
    noteCreepError,
    parked,
    noteOk,
    prune,
    handleCreepFault,
    retireFaultedCreep,
    takeFaultCount,
    countParked,
};
