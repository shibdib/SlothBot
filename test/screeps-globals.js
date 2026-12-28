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

module.exports = {
    constants: constants,
    fillMissing: fillMissing,
};
