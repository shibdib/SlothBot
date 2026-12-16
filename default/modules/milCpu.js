/*
 * milcpu: tiny helpers that make repeated military work cheaper without
 * changing any decision. Nothing here skips a tick or throttles anything.
 */

'use strict';

// A per-tick memo bag. Reset happens lazily when the tick changes.
function tickBag() {
    return {tick: -1, map: Object.create(null)};
}

// Single-flight: fn runs once per key per tick. Falsy and null results are
// memoized too (the wrapper object distinguishes "not computed" from null).
function memoTick(bag, key, tick, fn) {
    if (bag.tick !== tick) {
        bag.tick = tick;
        bag.map = Object.create(null);
    }
    const hit = bag.map[key];
    if (hit !== undefined) return hit.v;
    const v = fn();
    bag.map[key] = {v: v};
    return v;
}

// Same decision as: clear && (!onRoad || hubRange > 10), where
// clear = hubRange > 8 && !nearEdge && !onApron.
// The road look is lazy: it only runs when it can change the answer.
function parkEarlyExit(hubRange, nearEdge, onApron, onRoadFn) {
    const clear = hubRange > 8 && !nearEdge && !onApron;
    if (!clear) return false;
    if (hubRange > 10) return true;
    return !onRoadFn();
}

// Memo key for a dest-facing park goal. Identical to the inline concatenation
// it replaces, so the same (room, dest, name) triple always maps to one slot.
function parkGoalKey(roomName, dest, creepName) {
    return roomName + '|' + dest + '|' + creepName;
}

module.exports = {
    tickBag,
    memoTick,
    parkEarlyExit,
    parkGoalKey,
};
