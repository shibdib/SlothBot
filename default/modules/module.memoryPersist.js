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
 * Ids and positions are packed by module.memPack on the save tick, in place,
 * so this stringify walks the short strings. The next tick unpacks lazily.
 * Segments are not touched.
 */

'use strict';

const SAVE_EVERY = 5;
const HOT_RATIO = 0.85;
const TIMEOUT_HEADROOM = 40;
const LOW_BUCKET = 2000;

let lastSaveTick = -1;
let epochTick = -1;
let packMod;

function memPack() {
    if (packMod && packMod.compressMemory) return packMod;
    try {
        packMod = require('module.memPack');
    } catch (e) {
        packMod = null;
    }
    if (!packMod || !packMod.compressMemory) packMod = require('./module.memPack');
    return packMod;
}

function statsWriteDue(time, sinceReset, enabled, interval) {
    if (!enabled) return false;
    const n = interval > 0 ? interval : 20;
    if ((time | 0) % n !== 0) return false;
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
    if (state.statsWrite) return true;
    if (state.bucket != null && state.bucket < LOW_BUCKET) return true;
    if (since >= SAVE_EVERY) return true;
    if (used <= limit * HOT_RATIO) return true;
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
function adoptMemory(memory) {
    if (!memory || typeof memory !== 'object') return memory;
    try {
        return memPack().adoptMemory(memory);
    } catch (e) {
        return memory;
    }
}

function finishTick(state) {
    const save = shouldSerialize(state);
    // Pack in place before the driver stringifies. A skipped tick leaves the
    // heap object unpacked. The next tick restores plain values.
    if (save && state.memory) {
        try {
            memPack().compressMemory(state.memory);
        } catch (e) { /* save unpacked rather than drop the tick */
        }
    }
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

function _resetForTest() {
    lastSaveTick = -1;
    epochTick = -1;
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
    shouldSerialize,
    sinceSave,
    finishTick,
    adoptMemory,
    slimPlan,
    dropNullFields,
    _resetForTest,
};
