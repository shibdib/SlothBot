/*
 * Shared Screeps global constants preload for Node test harnesses.
 *
 * Runners preload this (node -r ./test/screeps-globals.js, or NODE_OPTIONS=
 * --require ./test/screeps-globals.js) so every harness sees the full official
 * Screeps constants list, the same way live bot code does. Before this, each
 * harness hand-stubbed its own partial list, and valid Screeps code such as
 * hasActiveBodyparts(MOVE) failed with "ReferenceError: MOVE is not defined"
 * (bf-bug-20261227-181449850-10-fix1, path-incomplete-recovery-harness.js:455).
 *
 * Source of truth: test/screeps-constants.js, a verbatim copy of
 * @screeps/common/lib/constants (v2.17.1, ISC license).
 *
 * Module stubs: this file only supplies constants and RoomPosition. A harness
 * that stubs a bot module (for example pathUtils) must layer its overrides
 * over the real module ({...realModule, <overrides>}) so exports added later
 * are never missing from the stub. pathMove.js destructures HOP_MAXOPS,
 * ECON_MAZE_MAXOPS and mazeOpsCapForSearch from pathUtils at load time, so a
 * stub without them fails at load. Fix the stub (spread the real module);
 * do not add defensive guards in production code around a missing export.
 * A stub must also not replace an export the production module computes
 * (for example mazeOpsCapForSearch) with a fake of a different signature;
 * keep the real implementation unless the test is about that function.
 *
 * Budget scope: tests of shibPath search budgets must cover both mover kinds.
 * Combat movers keep distance scaling and the full maze budget on hop and main
 * searches; only economy movers are capped (hop in an obstacle room at
 * HOP_MAXOPS, main search at ECON_MAZE_MAXOPS).
 *
 * Escalation state: shibMove clears memory._mazeOpsRetry for a creep that has
 * no path state for its destination, so a test of an escalated search must run
 * the first (missing) tick and the retry tick on the same creep. Seeding the
 * flag on a fresh creep does not reproduce the escalation.
 *
 * Rules:
 * - A constant is installed only when the target does not already have it
 *   (target[k] === undefined), with a normal writable assignment, so a harness
 *   that sets its own value keeps it and nothing becomes non-configurable.
 * - Harnesses that evaluate bot source inside a vm context (vm.createContext /
 *   vm.runInNewContext) get their own global object, which does not inherit
 *   from globalThis. Those context objects are filled the same way, only for
 *   constants they do not define themselves. The idleFor sandbox in
 *   path-incomplete-recovery-harness.js is exactly this case.
 */
'use strict';

const constants = require('./screeps-constants');
const vm = require('vm');

const KEYS = Object.keys(constants);

function fillMissing(target) {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return 0;
    let added = 0;
    for (let i = 0; i < KEYS.length; i++) {
        const k = KEYS[i];
        let missing;
        try {
            missing = target[k] === undefined;
        } catch (e) {
            missing = false;
        }
        if (!missing) continue;
        try {
            target[k] = constants[k];
            added++;
        } catch (e) {
            // Read-only or frozen target: leave it as the harness made it.
        }
    }
    return added;
}

fillMissing(globalThis);

if (!vm.__screepsGlobalsContextsPatched) {
    vm.__screepsGlobalsContextsPatched = true;

    const origCreateContext = vm.createContext;
    vm.createContext = function createContext(contextObject) {
        if (arguments.length === 0 || contextObject === null || contextObject === undefined) {
            const fresh = {};
            fillMissing(fresh);
            const rest = Array.prototype.slice.call(arguments, 1);
            return origCreateContext.apply(this, [fresh].concat(rest));
        }
        fillMissing(contextObject);
        return origCreateContext.apply(this, arguments);
    };

    const origRunInNewContext = vm.runInNewContext;
    vm.runInNewContext = function runInNewContext(code, contextObject) {
        let ctx = contextObject;
        if (ctx === null || ctx === undefined) ctx = {};
        fillMissing(ctx);
        const rest = Array.prototype.slice.call(arguments, 2);
        return origRunInNewContext.apply(this, [code, ctx].concat(rest));
    };

    if (vm.Script && vm.Script.prototype && typeof vm.Script.prototype.runInNewContext === 'function') {
        const origScriptRun = vm.Script.prototype.runInNewContext;
        vm.Script.prototype.runInNewContext = function runInNewContext(contextObject) {
            let ctx = contextObject;
            if (ctx === null || ctx === undefined) ctx = {};
            fillMissing(ctx);
            const rest = Array.prototype.slice.call(arguments, 1);
            return origScriptRun.apply(this, [ctx].concat(rest));
        };
    }
}

// Core Screeps prototype the constants list does not include. Harnesses that
// load bot code constructing positions (for example role.drone.js:
// "new RoomPosition(...)") failed with "ReferenceError: RoomPosition is not
// defined" (bf-bug-20261217-152039978-68-fix1, rebuild-escort-fresh-harness.js)
// unless they hand-stubbed it. Installed only when missing, so a harness with
// its own RoomPosition keeps it. Methods match the Screeps API for same-room
// positions; a target in another room is Infinity away.
if (typeof globalThis.RoomPosition === 'undefined') {
    const DIRS = [
        [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1],
    ];
    const unwrap = (t) => (t && t.pos ? t.pos : t);
    class RoomPosition {
        constructor(x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
        }
        getRangeTo(x, y) {
            let tx, ty, troom;
            if (typeof x === 'object') {
                const p = unwrap(x);
                if (!p) return Infinity;
                tx = p.x; ty = p.y; troom = p.roomName;
            } else {
                tx = x; ty = y; troom = this.roomName;
            }
            if (troom !== undefined && troom !== this.roomName) return Infinity;
            return Math.max(Math.abs(this.x - tx), Math.abs(this.y - ty));
        }
        inRangeTo(x, y, range) {
            if (typeof x === 'object') return this.getRangeTo(x) <= y;
            return this.getRangeTo(x, y) <= range;
        }
        isNearTo(x, y) {
            return this.getRangeTo(x, y) <= 1;
        }
        isEqualTo(x, y) {
            if (typeof x === 'object') {
                const p = unwrap(x);
                return !!p && p.x === this.x && p.y === this.y && p.roomName === this.roomName;
            }
            return x === this.x && y === this.y;
        }
        getDirectionTo(x, y) {
            let tx, ty;
            if (typeof x === 'object') {
                const p = unwrap(x);
                tx = p.x; ty = p.y;
            } else {
                tx = x; ty = y;
            }
            const dx = Math.sign(tx - this.x);
            const dy = Math.sign(ty - this.y);
            const i = DIRS.findIndex((d) => d[0] === dx && d[1] === dy);
            return i < 0 ? 0 : i + 1;
        }
        toString() {
            return '[' + this.roomName + ' pos ' + this.x + ',' + this.y + ']';
        }
    }
    globalThis.RoomPosition = RoomPosition;
}
module.exports = {
    constants: constants,
    fillMissing: fillMissing,
};
