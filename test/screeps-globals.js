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

function createMinimalLodash() {
    const _ = {};
    _.isArray = Array.isArray;
    _.isObject = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
    _.isFunction = (v) => typeof v === 'function';
    _.isString = (v) => typeof v === 'string';
    _.isNumber = (v) => typeof v === 'number';
    _.isUndefined = (v) => v === undefined;
    _.isNil = (v) => v === null || v === undefined;
    _.keys = (o) => (o ? Object.keys(o) : []);
    _.values = (o) => (o ? Object.values(o) : []);
    _.toArray = (c) => (Array.isArray(c) ? c : (c && typeof c === 'object' ? Object.values(c) : []));
    const toIter = (fn) => {
        if (typeof fn === 'function') return fn;
        if (typeof fn === 'string') return (x) => (x ? x[fn] : undefined);
        if (fn && typeof fn === 'object') return (x) => Object.keys(fn).every((k) => x && x[k] === fn[k]);
        return (x) => x;
    };
    _.filter = (c, fn) => _.toArray(c).filter(toIter(fn));
    _.find = (c, fn) => _.toArray(c).find(toIter(fn));
    _.map = (c, fn) => _.toArray(c).map(toIter(fn));
    _.forEach = (c, fn) => {
        if (Array.isArray(c)) c.forEach(fn);
        else if (c && typeof c === 'object') Object.keys(c).forEach((k) => fn(c[k], k, c));
        return c;
    };
    _.each = _.forEach;
    _.some = (c, fn) => _.toArray(c).some(toIter(fn));
    _.every = (c, fn) => _.toArray(c).every(toIter(fn));
    _.reduce = (c, fn, init) => _.toArray(c).reduce(fn, init);
    _.includes = (c, v) => (Array.isArray(c) || typeof c === 'string' ? c.includes(v) : _.toArray(c).includes(v));
    _.sum = (c, fn) => _.toArray(c).reduce((a, x) => a + (fn ? Number(toIter(fn)(x)) || 0 : Number(x) || 0), 0);
    _.sumBy = (c, fn) => _.sum(c, fn);
    _.min = (c, fn) => {
        const arr = _.toArray(c);
        if (!arr.length) return Infinity;
        const it = fn ? toIter(fn) : (x) => x;
        let best = arr[0], bestV = it(arr[0]);
        for (let i = 1; i < arr.length; i++) { const v = it(arr[i]); if (v < bestV) { best = arr[i]; bestV = v; } }
        return best;
    };
    _.minBy = _.min;
    _.max = (c, fn) => {
        const arr = _.toArray(c);
        if (!arr.length) return -Infinity;
        const it = fn ? toIter(fn) : (x) => x;
        let best = arr[0], bestV = it(arr[0]);
        for (let i = 1; i < arr.length; i++) { const v = it(arr[i]); if (v > bestV) { best = arr[i]; bestV = v; } }
        return best;
    };
    _.maxBy = _.max;
    _.sortBy = (c, fn) => {
        const it = toIter(fn);
        return _.toArray(c).slice().sort((a, b) => {
            const va = it(a), vb = it(b);
            return va < vb ? -1 : va > vb ? 1 : 0;
        });
    };
    _.groupBy = (c, fn) => {
        const it = toIter(fn);
        const out = {};
        for (const item of _.toArray(c)) {
            const k = String(it(item));
            (out[k] = out[k] || []).push(item);
        }
        return out;
    };
    _.countBy = (c, fn) => {
        const it = toIter(fn);
        const out = {};
        for (const item of _.toArray(c)) {
            const k = String(it(item));
            out[k] = (out[k] || 0) + 1;
        }
        return out;
    };
    _.uniq = (c) => Array.from(new Set(_.toArray(c)));
    _.compact = (c) => _.toArray(c).filter(Boolean);
    _.flatten = (c) => _.toArray(c).reduce((a, x) => a.concat(Array.isArray(x) ? x : [x]), []);
    _.first = (c) => _.toArray(c)[0];
    _.head = _.first;
    _.last = (c) => { const a = _.toArray(c); return a[a.length - 1]; };
    _.size = (c) => (c == null ? 0 : Array.isArray(c) || typeof c === 'string' ? c.length : Object.keys(c).length);
    _.isEmpty = (c) => _.size(c) === 0;
    _.clone = (v) => (Array.isArray(v) ? v.slice() : (v && typeof v === 'object' ? Object.assign({}, v) : v));
    _.cloneDeep = (v) => (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);
    _.pick = (o, keys) => { const out = {}; for (const k of (Array.isArray(keys) ? keys : [keys])) if (o && k in o) out[k] = o[k]; return out; };
    _.omit = (o, keys) => { const ks = new Set(Array.isArray(keys) ? keys : [keys]); const out = {}; for (const k of Object.keys(o || {})) if (!ks.has(k)) out[k] = o[k]; return out; };
    _.get = (o, p, d) => { const parts = Array.isArray(p) ? p : String(p).split('.'); let cur = o; for (const k of parts) { if (cur == null) return d; cur = cur[k]; } return cur === undefined ? d : cur; };
    _.assign = Object.assign;
    _.merge = Object.assign;
    _.range = (start, end, step) => {
        if (end === undefined) { end = start; start = 0; }
        step = step === undefined ? (start < end ? 1 : -1) : step;
        const out = [];
        for (let i = start; step > 0 ? i < end : i > end; i += step) out.push(i);
        return out;
    };
    _.sample = (c) => { const a = _.toArray(c); return a.length ? a[0] : undefined; };
    return _;
}

function loadLodash() {
    try { return require('lodash'); } catch (e) { return createMinimalLodash(); }
}

function makeDefaultCpu() {
    const startMs = Date.now();
    return {
        limit: 100,
        tickLimit: 500,
        bucket: 10000,
        getUsed: function () {
            if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
                return performance.now();
            }
            return Date.now() - startMs;
        },
    };
}

const SHARED_LODASH = loadLodash();

function fillRuntimeDefaults(target) {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return;
    try {
        if (target._ === undefined) target._ = SHARED_LODASH;
    } catch (e) { /* read-only */ }
    try {
        if (target.Game === undefined) {
            target.Game = {
                time: 1,
                cpu: makeDefaultCpu(),
                rooms: {},
                creeps: {},
                structures: {},
                spawns: {},
                flags: {},
                gcl: { level: 1, progress: 0, progressTotal: 1000000 },
                shard: { name: 'shard0', type: 'normal', ptr: false },
                map: { getRoomLinearDistance: () => 1 },
            };
        } else if (target.Game && typeof target.Game === 'object') {
            if (!target.Game.cpu) target.Game.cpu = makeDefaultCpu();
            else if (typeof target.Game.cpu.getUsed !== 'function') target.Game.cpu.getUsed = makeDefaultCpu().getUsed;
        }
    } catch (e) { /* read-only */ }
}

const origFillMissing = fillMissing;
fillMissing = function fillMissingWithRuntime(target) {
    const added = origFillMissing(target);
    fillRuntimeDefaults(target);
    return added;
};

fillRuntimeDefaults(globalThis);

module.exports = {
    constants: constants,
    fillMissing: fillMissing,
    fillRuntimeDefaults: fillRuntimeDefaults,
    lodash: SHARED_LODASH,
};
