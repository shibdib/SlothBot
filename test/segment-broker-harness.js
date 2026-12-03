/*
 * Segment broker (module.segmentManager): request/plan/pinActive, save cap, reset reads.
 * Simulates the driver: setActiveSegments applies next tick and is capped at 10
 * (driver runtime.js:129-146); loaded segments are copied into RawMemory.segments
 * (runtime.js:191-195); every key there is saved and more than 10 keys throws
 * (runtime.js:250-268). Run: node test/segment-broker-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const Module = require('module');

const FILE = path.join(__dirname, '../default/modules/module.segmentManager.js');
const pcStub = {
    importPathCache: (x) => x.e || {},
    exportPathCache: (c, limit) => {
        if (limit == null) return {e: c};
        const e = {};
        Object.keys(c).slice(0, limit).forEach((k) => { e[k] = c[k]; });
        return {e};
    },
    PATH_CACHE_MAX: 1e9,
};
const memoryPersist = require(path.join(__dirname, '../default/modules/module.memoryPersist.js'));
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
    if (req === 'pathPathCache') return 'pathPathCache';
    if (req === 'module.memoryPersist') return path.join(__dirname, '../default/modules/module.memoryPersist.js');
    return origResolve.call(this, req, ...rest);
};
require.cache.pathPathCache = {id: 'pathPathCache', filename: 'pathPathCache', loaded: true, exports: pcStub};

global._ = {
    size: (v) => (v == null ? 0 : (typeof v === 'string' || Array.isArray(v) ? v.length : Object.keys(v).length)),
    filter: (a, f) => a.filter(f),
};
const logs = [];
global.log = {d: () => {}, a: (m) => logs.push(m), e: (m) => logs.push('E ' + m)};
global.INTEL_VERSION = 5;
global.PATHFINDER_VERSION = 1;
global.CREEP_LIFE_TIME = 1500;
global.GRAFANA_STATS = true;
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';
global.LOAN_CHECK = false;
global.INTEL_ROOM_PURGE = [];
global.rebuildIntelIndexes = () => {};

// ---- fake driver ----
const db = {};            // persisted segments
let activeDb = [];        // user.activeSegments
let maxSaved = 0;
let maxActive = 0;
let saveThrows = 0;
function startTick(t) {
    global.Game = {time: t};
    const segs = Object.create(null);
    for (const id of activeDb) segs[id] = db[id] || '';
    let requested;
    global.RawMemory = {
        segments: segs,
        setActiveSegments(ids) {
            if (ids.length > 10) throw new Error('Only 10 memory segments can be active at the same time');
            requested = ids.slice();
        },
        setPublicSegments() {},
        setDefaultPublicSegment() {},
        setActiveForeignSegment() {},
    };
    return () => {
        const keys = Object.keys(segs);
        if (keys.length > 10) {
            saveThrows++;
            return;
        }
        maxSaved = Math.max(maxSaved, keys.length);
        for (const k of keys) db[k] = segs[k];
        if (requested) {
            activeDb = requested;
            maxActive = Math.max(maxActive, requested.length);
        }
    };
}

function freshModule() {
    delete require.cache[require.resolve(FILE)];
    global._segBroker = undefined;
    return require(FILE);
}

// Mirror of the grafana writers: write only when loaded, on tick % 20 === statsPhase(20)
// (13 by default, off the shared % 20 === 0 gameplay tick).
const grafanaWrites = {30: 0, 31: 0, 32: 0};
let grafanaMisses = 0;
function grafanaTick(sm) {
    if (Game.time % 20 !== memoryPersist.statsPhase(20)) return;
    for (const id of [30, 31, 32]) {
        if (RawMemory.segments[id] === undefined) {
            grafanaMisses++;
            sm.noteMiss(id, 'grafana');
            continue;
        }
        RawMemory.segments[id] = JSON.stringify({t: Game.time, id});
        grafanaWrites[id]++;
    }
}

function runTick(sm, t, opts) {
    const save = startTick(t);
    if (opts && opts.boot) {
        sm.init();          // boot tick: requestBootSegments() only
        save();
        return;
    }
    sm.init();
    sm.retrieveIntel();
    sm.retrievePathing();
    if (opts && opts.mutate) opts.mutate();
    sm.storeIntel();
    sm.storePathing();
    sm.storeAllyRequests();
    grafanaTick(sm);
    sm.pinActive();
    save();
}

// ---- 1. cold start: old code had all 10 active; seed the db ----
global.Memory = {intelVersion: 5, pathingVersion: 1};
const rooms = {};
for (let i = 0; i < 40; i++) rooms['W' + i + 'N1'] = {name: 'W' + i + 'N1', owner: i % 3 ? 'x' : undefined, level: i % 8};
for (let s = 0; s < 4; s++) {
    const part = {};
    Object.keys(rooms).forEach((r, i) => { if (i % 4 === s) part[r] = rooms[r]; });
    db[s] = JSON.stringify(part);
}
db[69] = JSON.stringify({e: {p1: {path: 'abc', tick: 1}}});
db[70] = JSON.stringify({r1: {route: ['A'], tick: 1}});
db[90] = '{"requests":{}}';
activeDb = [0, 1, 2, 3, 69, 70, 90, 30, 31, 32];

let sm = freshModule();
global.CACHE = {};
global.INTEL = {};
runTick(sm, 1000, {boot: true});
// boot tick asks for intel + paths; nothing else is due on 1001
assert.deepStrictEqual(activeDb.slice().sort((a, b) => a - b), [0, 1, 2, 3, 33, 69, 70], 'boot asks for intel+path+report, got ' + activeDb);
runTick(sm, 1001);
assert.strictEqual(Object.keys(INTEL).length, 40, 'intel read on tick 2');
assert.deepStrictEqual(CACHE.ROUTE_CACHE, {r1: {route: ['A'], tick: 1}}, 'routes read');
assert.ok(CACHE.PATH_CACHE.p1, 'paths read');
assert.ok(!activeDb.includes(0), 'intel released after the read: ' + activeDb);
assert.ok(!activeDb.includes(69) && !activeDb.includes(70), '69/70 released after the read: ' + activeDb);
assert.ok(!activeDb.includes(33), '33 dropped after reportParsed: ' + activeDb);

// ---- 2. long run: caps hold, stats segments loaded on every stats tick ----
let changed = 0;
for (let t = 1002; t < 4000; t++) {
    runTick(sm, t, {
        mutate: () => {
            if (t % 700 === 0) {
                INTEL['W' + t + 'S1'] = {name: 'W' + t + 'S1'};
                Memory.forceIntel = true;
                changed++;
            }
        },
    });
    if (t % 20 === memoryPersist.statsPhase(20)) {
        assert.ok(RawMemory.segments[30] !== undefined, '30 loaded on stats tick ' + t);
    }
    const nextList = sm.plan(t + 1).list;
    if (!sm.intelStoreDue(t + 1)) {
        assert.ok(![0, 1, 2, 3].some((id) => nextList.includes(id)),
            'intel not planned when no store is due at ' + (t + 1) + ': ' + nextList);
    }
    if (!sm.pathingStoreDue(t + 1)) {
        assert.ok(!nextList.includes(69) && !nextList.includes(70),
            'path not planned when no store is due at ' + (t + 1) + ': ' + nextList);
    }
}
assert.strictEqual(saveThrows, 0, 'never more than 10 saved keys');
assert.ok(maxSaved <= 10 && maxActive <= 10, `caps ${maxSaved}/${maxActive}`);
assert.strictEqual(grafanaMisses, 0, 'no grafana misses');
assert.ok(grafanaWrites[30] >= 145 && grafanaWrites[31] === grafanaWrites[30] && grafanaWrites[32] === grafanaWrites[30], 'stats written every 20: ' + JSON.stringify(grafanaWrites));
const st = sm.stats();
assert.ok(st.freeSlots.avg > 9, 'free slots avg ' + st.freeSlots.avg);
assert.ok(st.freeSlots.min >= 3, 'free slots min ' + st.freeSlots.min);
assert.strictEqual(st.missedReads, 0, 'no misses');
assert.strictEqual(st.intelRead, 1);
// stats() resets the window
assert.strictEqual(sm.stats().freeSlots.min, 0, 'empty window after reset');

// rotation: 90 loaded on tick%15==7. Intel/path stay off except when a store is due.
{
    for (let t = 4000; t < 4050; t++) runTick(sm, t);
    const save = startTick(4100);
    sm.pinActive();
    save();
    assert.ok(!activeDb.includes(90));
    let s2 = startTick(15 * 280 + 6);
    sm.pinActive();
    s2();
    assert.ok(activeDb.includes(90), '90 on rotation');
    let idleAt = 0;
    for (let t = 4101; t < 4300; t++) {
        if (!sm.intelStoreDue(t + 1) && !sm.pathingStoreDue(t + 1) && ((t + 1) % 15 !== 7)) {
            idleAt = t;
            break;
        }
    }
    assert.ok(idleAt, 'found an idle tick after stores landed');
    s2 = startTick(idleAt);
    sm.pinActive();
    s2();
    assert.ok(![0, 1, 2, 3, 69, 70].some((id) => activeDb.includes(id)),
        'idle caches stay off when no store is due: ' + activeDb);
    let dueAt = 0;
    for (let t = idleAt + 1; t < idleAt + 600; t++) {
        if (sm.intelStoreDue(t)) {
            dueAt = t;
            break;
        }
    }
    assert.ok(dueAt, 'intel store eventually due');
    s2 = startTick(dueAt - 1);
    sm.pinActive();
    s2();
    assert.ok([0, 1, 2, 3].every((i) => activeDb.includes(i)), 'intel requested the tick a store is due: ' + activeDb);
}

// ---- 3. intel survives a global reset (all four written together) ----
const before = JSON.stringify(Object.keys(INTEL).sort());
assert.ok(changed > 0);
sm = freshModule();
global.INTEL = {};
global.CACHE = {};
runTick(sm, 6000, {boot: true});
runTick(sm, 6001);
assert.strictEqual(JSON.stringify(Object.keys(INTEL).sort()), before, 'intel round-trips through the segments');

// ---- 4. save cap: writes defer instead of breaking the tick ----
{
    activeDb = [];
    const save = startTick(7000);
    for (let i = 40; i < 49; i++) RawMemory.segments[i] = '';   // 9 loaded
    assert.strictEqual(sm.write(41, 'x'), true, 'write to a loaded segment is free');
    assert.strictEqual(sm.write(5, 'y'), true, '10th key fits');
    assert.strictEqual(sm.write(6, 'z'), false, '11th key defers');
    assert.strictEqual(sm.writeMany({7: 'a', 8: 'b'}), false, 'group defers whole');
    assert.ok(RawMemory.segments[7] === undefined && RawMemory.segments[8] === undefined, 'nothing partial');
    const next = sm.plan(7001).list;
    assert.ok(next.includes(6) && next.includes(7) && next.includes(8), 'deferred ids requested next tick: ' + next);
    assert.ok(Object.keys(RawMemory.segments).length <= 10);
    save();
    assert.ok(sm.stats().deferredWrites >= 2);
}

// ---- 5. requests: priority order, cap 10, every/phase, until ----
{
    sm = freshModule();
    global.Game = {time: 100};
    const P = sm.PRIORITY;
    for (let i = 40; i < 60; i++) sm.request(i, 5 + (i % 3), {until: 200});
    const p = sm.plan(101);
    assert.strictEqual(p.list.length, 10, 'cap 10');
    assert.ok(p.requested > 10, 'requested counts all');
    // unread intel/path outrank everything
    [0, 1, 2, 3, 69, 70].forEach((id) => assert.ok(p.list.includes(id), 'unread ' + id));
    sm.request(80, 1, {every: 10, phase: 3, until: 500});
    assert.ok(!sm.plan(102).list.includes(80) || sm.plan(102).list.length < 10);
    sm.release(80);
    for (let i = 40; i < 60; i++) sm.release(i);
    sm.request(80, 1, {every: 10, phase: 3, until: 500});
    assert.ok(sm.plan(103).list.includes(80), 'phase hit');
    assert.ok(!sm.plan(104).list.includes(80), 'phase miss');
    assert.ok(!sm.plan(503).list.includes(80), 'until expired');
    sm.request(81, P.DIRTY);
    assert.ok(sm.plan(101).list.includes(81), 'one-shot for next tick');
    assert.ok(!sm.plan(102).list.includes(81), 'one-shot gone after');
    assert.strictEqual(sm.request(120, 1), false, 'bad id');
}

// ---- 6. unread intel retries count as missed reads, then succeed ----
{
    sm = freshModule();
    global.INTEL = {};
    global.CACHE = {};
    activeDb = [69, 70];
    runTick(sm, 8001);           // intel not loaded: miss, request
    const s1 = sm.stats();
    assert.strictEqual(s1.missedReads, 4, 'four intel misses');
    assert.strictEqual(s1.intelRead, 0);
    runTick(sm, 8002);
    assert.ok(Object.keys(INTEL).length > 0, 'intel read next tick');
}

// ---- 7. path/route store: empty caches leave the active set; big exports shrink in one pass ----
const realStringify = JSON.stringify;
function countStringify(fn) {
    let n = 0;
    JSON.stringify = function (...args) {
        n++;
        return realStringify.apply(JSON, args);
    };
    try {
        fn();
    } finally {
        JSON.stringify = realStringify;
    }
    return n;
}
function bigPaths(n) {
    const c = {};
    for (let i = 0; i < n; i++) c['k' + i] = {path: 'x'.repeat(3000), tick: 9000 + i, key: 'k' + i};
    return c;
}
function bigRoutes(n) {
    const c = {};
    for (let i = 0; i < n; i++) c['r' + i] = {route: ['W1N1'], tick: 9000 + i, pad: 'y'.repeat(4000)};
    return c;
}
// Read the pathing segments, run the path/route store once, then plan and land the writes.
function storeOnce(t, fill) {
    const save = startTick(t);
    sm.retrievePathing();
    fill();
    const n = countStringify(() => sm.storePathing());
    sm.pinActive();
    save();
    return n;
}

{
    // (a) after the first read an empty cache does not keep 69/70 active; a due store pins them
    sm = freshModule();
    global.INTEL = {};
    global.CACHE = {};
    Memory.pathingVersion = 1;
    activeDb = [69, 70];
    db[69] = '';
    db[70] = '';
    storeOnce(9400, () => {});
    assert.ok(!activeDb.includes(69) && !activeDb.includes(70), 'empty path/route not kept active: ' + activeDb);
    assert.ok(!sm.plan(9401).list.includes(69), '69 not planned right after its store');
    assert.ok(sm.plan(10901).list.includes(69) && sm.plan(10901).list.includes(70), 'due store pins 69/70');
}

{
    // (b) an oversized path export is trimmed in one pass and stored
    sm = freshModule();
    global.INTEL = {};
    global.CACHE = {};
    Memory.pathingVersion = 1;
    activeDb = [69, 70];
    db[69] = '';
    db[70] = '';
    const n = storeOnce(9000, () => { CACHE.PATH_CACHE = bigPaths(60); });
    assert.ok(n <= 2, 'path store stringifies at most twice, got ' + n);
    assert.ok(db[69].length > 0 && db[69].length < 100000, 'trimmed path export stored');
    const kept = Object.keys(JSON.parse(db[69]).e).length;
    assert.ok(kept > 0 && kept < 60, 'trim kept some but not all entries: ' + kept);
}

{
    // (b2) a path export that cannot fit after one trim pass is cleared, still with <= 2 stringifies
    const realExport = pcStub.exportPathCache;
    pcStub.exportPathCache = (c) => ({e: c});
    try {
        sm = freshModule();
        global.INTEL = {};
        global.CACHE = {};
        Memory.pathingVersion = 1;
        activeDb = [69, 70];
        db[69] = '';
        db[70] = '';
        const n = storeOnce(9100, () => { CACHE.PATH_CACHE = bigPaths(60); });
        assert.ok(n <= 2, 'unfittable path store stringifies at most twice, got ' + n);
        assert.strictEqual(db[69], '', 'path payload that cannot fit is cleared');
    } finally {
        pcStub.exportPathCache = realExport;
    }
}

{
    // (b3) an oversized route cache is trimmed in one pass, keeping the newest entries
    sm = freshModule();
    global.INTEL = {};
    global.CACHE = {};
    Memory.pathingVersion = 1;
    activeDb = [69, 70];
    db[69] = '';
    db[70] = '';
    const n = storeOnce(9200, () => { CACHE.ROUTE_CACHE = bigRoutes(40); });
    assert.ok(n <= 2, 'route store stringifies at most twice, got ' + n);
    assert.ok(db[70].length > 0 && db[70].length < 100000, 'trimmed route cache stored');
    const routes = JSON.parse(db[70]);
    const kept = Object.keys(routes).length;
    assert.ok(kept > 0 && kept < 40, 'route trim kept some but not all entries: ' + kept);
    assert.ok(routes.r39, 'newest route entry kept');
}

{
    // (c) a small payload stores on schedule and the CREEP_LIFE_TIME cadence is unchanged
    sm = freshModule();
    global.INTEL = {};
    global.CACHE = {};
    Memory.pathingVersion = 1;
    activeDb = [69, 70];
    db[69] = '';
    db[70] = '';
    storeOnce(9300, () => { CACHE.PATH_CACHE = bigPaths(3); });
    const stored = JSON.parse(db[69]);
    assert.strictEqual(Object.keys(stored.e).length, 3, 'small path payload stored unchanged');
    assert.ok(!sm.pathingStoreDue(10800), 'cadence holds until CREEP_LIFE_TIME passes');
    assert.ok(sm.pathingStoreDue(10801), 'store due again after CREEP_LIFE_TIME');
}

{
    // (d) an oversized path export asks exportPathCache for a capped subset once, not in a loop
    const realExport = pcStub.exportPathCache;
    const limits = [];
    pcStub.exportPathCache = (c, limit) => {
        limits.push(limit);
        return realExport(c, limit);
    };
    try {
        sm = freshModule();
        global.INTEL = {};
        global.CACHE = {};
        Memory.pathingVersion = 1;
        activeDb = [69, 70];
        db[69] = '';
        db[70] = '';
        const n = storeOnce(9500, () => { CACHE.PATH_CACHE = bigPaths(60); });
        assert.strictEqual(limits.length, 2, 'export called once uncapped and once capped, got ' + limits.length);
        assert.strictEqual(limits[0], undefined, 'first export is uncapped');
        assert.ok(typeof limits[1] === 'number' && limits[1] > 0 && limits[1] < 60,
            'second export is capped below the entry count: ' + limits[1]);
        assert.ok(n <= 2, 'capped path store stringifies at most twice, got ' + n);
        assert.ok(db[69].length > 0 && db[69].length < 100000, 'capped path export stored');
    } finally {
        pcStub.exportPathCache = realExport;
    }
}

console.log('segment-broker-harness: ok');
