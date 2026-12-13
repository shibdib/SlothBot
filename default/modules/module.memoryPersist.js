/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Parsed Memory already stays on the heap (main.tryInitSameMemory). The
 * driver still JSON.stringifies RawMemory._parsed after loop() and bills
 * that CPU (screeps/driver lib/runtime/runtime.js). Deleting _parsed skips
 * the write. The heap object keeps the unsaved ticks. A global reset in
 * that gap reloads the last string that was actually saved.
 *
 * Segments are not part of this. pinActive and segments 30-32 are untouched.
 *
 * Load-time pure: no requires, and globals (GRAFANA_PHASE, global) are read
 * only inside functions.
 */

'use strict';

const SAVE_EVERY = 5;
const HOT_RATIO = 0.85;
const TIMEOUT_HEADROOM = 40;
const LOW_BUCKET = 2000;

let lastSaveTick = -1;
let epochTick = -1;
// Egg names whose Memory.creeps entry was already part of a saved Memory.
// Module-level: lost on global reset, which is fine (a reset reloads the saved string).
// module.cleanup also skips spawning eggs, so an egg's entry survives until it hatches.
let savedEggs = Object.create(null);

const STATS_PHASE_DEFAULT = 13;

/**
 * Stats write offset inside the interval. 13 is not a multiple of 5, so the
 * stats tick never lands on the % 5 / % 10 / % 20 / % 50 / % 100 === 0
 * gameplay cadences. GRAFANA_PHASE overrides it.
 */
function statsPhase(interval) {
    const n = interval > 0 ? interval : 20;
    const raw = typeof GRAFANA_PHASE === 'number' ? GRAFANA_PHASE : STATS_PHASE_DEFAULT;
    return ((raw | 0) % n + n) % n;
}

function statsWriteDue(time, sinceReset, enabled, interval) {
    if (!enabled) return false;
    const n = interval > 0 ? interval : 20;
    if ((time | 0) % n !== statsPhase(n)) return false;
    if (sinceReset != null && sinceReset < 10) return false;
    return true;
}

/**
 * @param {{time:number, used:number, limit:number, tickLimit:number,
 *   bucket?:number, sinceSave:number, cooldown?:boolean, pixel?:boolean,
 *   statsWrite?:boolean}} state
 */
function shouldSerialize(state) {
    const limit = state.limit > 0 ? state.limit : 1;
    const used = state.used > 0 ? state.used : 0;
    const tickLimit = state.tickLimit > 0 ? state.tickLimit : 500;
    const since = state.sinceSave == null ? SAVE_EVERY : state.sinceSave;
    const nearTimeout = tickLimit - used < TIMEOUT_HEADROOM;
    if (nearTimeout && since < SAVE_EVERY * 2) return false;
    if (state.cooldown) return true;
    if (state.pixel) return true;
    // A new egg's Memory.creeps entry exists only on the heap until a save.
    // A global reset in a skipped gap would lose its role and operation.
    if (state.newEgg) return true;
    if (state.statsWrite) return true;
    if (state.bucket != null && state.bucket < LOW_BUCKET) return true;
    if (since >= SAVE_EVERY) return true;
    if (used <= limit * HOT_RATIO) return true;
    return false;
}

/**
 * True when a spawning egg has not been covered by a saved Memory yet.
 * @param {string[]} [eggs] names of creeps currently spawning
 */
function hasUnsavedEgg(eggs) {
    if (!eggs || !eggs.length) return false;
    for (let i = 0; i < eggs.length; i++) {
        if (eggs[i] && !savedEggs[eggs[i]]) return true;
    }
    return false;
}

function sinceSave(time) {
    // First tick of a global is 0 so a hot boot does not stringify on top of
    // the require. The gap still closes after SAVE_EVERY ticks.
    if (epochTick < 0) epochTick = time;
    if (lastSaveTick < 0) return time - epochTick;
    return time - lastSaveTick;
}

/**
 * Leave _parsed set when this tick should be saved. Otherwise delete it so
 * the engine does not stringify. Returns true when the tick will be saved.
 */
function finishTick(state) {
    if (state.newEgg === undefined) state.newEgg = hasUnsavedEgg(state.eggs);
    const save = shouldSerialize(state);
    if (typeof global !== 'undefined') {
        const note = global._memPersist || (global._memPersist = {saved: 0, skipped: 0, last: 0});
        if (save) {
            note.saved++;
            note.last = state.time || 0;
        } else {
            note.skipped++;
        }
    }
    if (save) {
        lastSaveTick = state.time || 0;
        // Only eggs still spawning matter; finished ones drop out of the book.
        savedEggs = Object.create(null);
        const eggs = state.eggs || [];
        for (let i = 0; i < eggs.length; i++) {
            if (eggs[i]) savedEggs[eggs[i]] = 1;
        }
        return true;
    }
    const raw = state.rawMemory;
    if (raw && raw._parsed) delete raw._parsed;
    return false;
}

function dropNullFields(obj) {
    if (!obj || typeof obj !== 'object') return 0;
    let n = 0;
    for (const key in obj) {
        if (obj[key] === null) {
            delete obj[key];
            n++;
        }
    }
    return n;
}

/**
 * Drop null scaffolding on a room plan. Layer objects stay, so writers can
 * still assign layer.packed. Packed arrays, rev, and nested objects stay.
 * @returns {number} keys removed
 */
function slimPlan(plan) {
    if (!plan || typeof plan !== 'object') return 0;
    let n = 0;
    n += dropNullFields(plan.anchors);
    n += dropNullFields(plan.meta);
    const layers = plan.layers;
    if (!layers || typeof layers !== 'object') return n;
    for (const name in layers) n += dropNullFields(layers[name]);
    return n;
}

/**
 * Which Memory object this tick should use. The heap copy (LastMemory) is
 * reused on any later tick of the same global, so unsaved writes survive a
 * skipped save. A fresh global has no heap copy and parses RawMemory.
 * @returns {'heap'|'raw'}
 */
function memorySourceFor(lastMemory, lastMemoryTick, gameTime) {
    if (!lastMemory || typeof lastMemoryTick !== 'number') return 'raw';
    if (!(gameTime > lastMemoryTick)) return 'raw';
    return 'heap';
}

function _resetForTest() {
    lastSaveTick = -1;
    epochTick = -1;
    savedEggs = Object.create(null);
    if (typeof global !== 'undefined' && global._memPersist) {
        global._memPersist.saved = 0;
        global._memPersist.skipped = 0;
        global._memPersist.last = 0;
    }
}

module.exports = {
    SAVE_EVERY,
    HOT_RATIO,
    TIMEOUT_HEADROOM,
    LOW_BUCKET,
    statsWriteDue,
    statsPhase,
    shouldSerialize,
    hasUnsavedEgg,
    sinceSave,
    finishTick,
    slimPlan,
    dropNullFields,
    memorySourceFor,
    _resetForTest,
};
