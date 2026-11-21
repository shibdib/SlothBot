/*
 * Snapshots (liveStructSnapshot / liveExtSnapshot / liveRoadSnapshot) in segments 45-49
 * (snapStore), next to plans in 40-44. Migration with verified read-back, reset reload,
 * not-loaded => keep everything (mayRemoveBuilt false, no new snapshot, planner gate),
 * dirty writes, restore. Run: node test/snap-store-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', 'default');
const MAP = {
    'module.segmentManager': path.join(ROOT, 'modules/module.segmentManager.js'),
    planStore: path.join(ROOT, 'modules/roomPlanner/planStore.js'),
    snapStore: path.join(ROOT, 'modules/roomPlanner/snapStore.js'),
    planDoc: path.join(ROOT, 'modules/roomPlanner/planDoc.js'),
    planRoads: path.join(ROOT, 'modules/roomPlanner/planRoads.js'),
};
const STUBS = {planUtils: {}, planSiteBudget: {}, planFlag: {isPlannerShadow: () => false}, planLayout: {computeLayoutPending: () => ({})}, planGeomRoads: {}};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
    if (MAP[req]) return MAP[req];
    if (STUBS[req]) return req;
    return origResolve.call(this, req, ...rest);
};
for (const k in STUBS) require.cache[k] = {id: k, filename: k, loaded: true, exports: STUBS[k]};
for (const k of ['SPAWN', 'STORAGE', 'TERMINAL', 'TOWER', 'EXTENSION', 'ROAD', 'LINK', 'CONTAINER', 'OBSERVER',
    'FACTORY', 'POWER_SPAWN', 'NUKER', 'LAB', 'RAMPART', 'WALL', 'EXTRACTOR']) {
    global['STRUCTURE_' + k] = k.toLowerCase();
}
global._ = {
    size: (v) => (v == null ? 0 : (typeof v === 'string' || Array.isArray(v) ? v.length : Object.keys(v).length)),
    filter: (a, f) => a.filter(f),
};
const logs = [];
global.log = {d: () => {}, a: (m) => logs.push(m), e: (m) => logs.push('E ' + m)};
Object.assign(global, {INTEL_VERSION: 5, PATHFINDER_VERSION: 1, CREEP_LIFE_TIME: 1500, GRAFANA_STATS: true,
    FRIENDLIES: [], MY_USERNAME: 'me', LOAN_CHECK: false, INTEL_ROOM_PURGE: [], rebuildIntelIndexes: () => {}});

const db = {};
let activeDb = [];
let saveThrows = 0;
function startTick(t) {
    global.Game = {time: t, rooms: {}};
    const segs = Object.create(null);
    for (const id of activeDb) segs[id] = db[id] || '';
    let requested;
    global.RawMemory = {
        segments: segs,
        setActiveSegments(ids) {
            if (ids.length > 10) throw new Error('Only 10 memory segments can be active at the same time');
            requested = ids.slice();
        },
        setPublicSegments() {}, setDefaultPublicSegment() {}, setActiveForeignSegment() {},
    };
    return () => {
        const keys = Object.keys(segs);
        if (keys.length > 10) {
            saveThrows++;
            return;
        }
        for (const k of keys) db[k] = segs[k];
        if (requested) activeDb = requested;
    };
}
function fresh() {
    for (const k of Object.keys(MAP)) delete require.cache[MAP[k]];
    global._segBroker = undefined;
    global._planStore = undefined;
    global._snapStore = undefined;
    const o = {};
    for (const k of Object.keys(MAP)) o[k] = require(MAP[k]);
    return o;
}
let M = fresh();
for (let s = 0; s < 4; s++) db[s] = '{}';
db[69] = JSON.stringify({e: {}});
db[70] = '{}';
global.Memory = {intelVersion: 5, pathingVersion: 1, rooms: {}};
global.CACHE = {};
global.INTEL = {};

// 24 rooms with snapshots + a plan each (plans go to 40-44, snapshots to 45-49).
const ROOMS = [];
const ORIG = {};
for (let i = 0; i < 24; i++) {
    const r = 'W' + (10 + i) + 'N' + (5 + (i % 3));
    ROOMS.push(r);
    const structs = Array.from({length: 40 + (i * 13) % 120}, (_, k) => ['tower', 'extension', 'rampart', 'spawn'][k % 4] + '@' + (k % 50) + ',' + ((k * 7 + i) % 50));
    const roads = Array.from({length: 60 + (i * 17) % 140}, (_, k) => (k % 50) + ',' + ((k * 3 + i) % 50));
    const exts = structs.filter((s) => s.startsWith('extension')).map((s) => s.split('@')[1]);
    const plan = M.planDoc.createEmptyPlan({mode: 'bunker'});
    Memory.rooms[r] = {plan, liveStructSnapshot: structs, liveExtSnapshot: exts, liveRoadSnapshot: roads, keep: i};
    ORIG[r] = {s: JSON.stringify(structs), e: JSON.stringify(exts), r: JSON.stringify(roads)};
}
Memory.rooms.X1 = {liveRoadSnapshot: ['1,1']};   // road snapshot only
const before = JSON.stringify(Memory).length;

function runTick(t, opts) {
    const save = startTick(t);
    if (opts && opts.boot) {
        M['module.segmentManager'].init();
        save();
        return;
    }
    const sm = M['module.segmentManager'];
    sm.init();
    sm.retrieveIntel();
    sm.retrievePathing();
    M.planStore.tick();
    M.snapStore.tick();
    if (opts && opts.mid) opts.mid();
    sm.storeIntel();
    sm.storePathing();
    sm.storeAllyRequests();
    M.planStore.flush();
    M.snapStore.flush();
    sm.pinActive();
    save();
}
function room(r) {
    return {name: r, memory: Memory.rooms[r], controller: {my: true}, lookForAt: () => [], find: () => []};
}

// ---- A. migration ----
activeDb = [0, 1, 2, 3, 69, 70];
let t = 2000;
runTick(t++);
assert.ok(ROOMS.every((r) => Object.getOwnPropertyDescriptor(Memory.rooms[r], 'liveStructSnapshot').enumerable), 'kept until verified');
for (let i = 0; i < 10; i++) runTick(t++);
const sx = Memory._snapSeg;
const px = Memory._planSeg;
assert.strictEqual(Object.keys(sx.m).length, 25, 'all snapshot rooms migrated: ' + Object.keys(sx.m).length);
assert.strictEqual(Object.keys(px.m).length, 24, 'plans migrated alongside');
const snapShards = [...new Set(Object.values(sx.r))];
const planShards = [...new Set(Object.values(px.r))];
assert.ok(snapShards.every((id) => id >= 45 && id <= 49), 'snapshots in 45-49: ' + snapShards);
assert.ok(planShards.every((id) => id >= 40 && id <= 44), 'plans in 40-44: ' + planShards);
for (const r of ROOMS) {
    const m = Memory.rooms[r];
    for (const f of ['liveStructSnapshot', 'liveExtSnapshot', 'liveRoadSnapshot']) {
        const d = Object.getOwnPropertyDescriptor(m, f);
        assert.ok(d && d.get && !d.enumerable, f + ' getter ' + r);
    }
    assert.strictEqual(JSON.stringify(m.liveStructSnapshot), ORIG[r].s);
    assert.strictEqual(JSON.stringify(m.liveRoadSnapshot), ORIG[r].r);
    assert.strictEqual(JSON.stringify(m.liveExtSnapshot), ORIG[r].e);
    assert.strictEqual(m.keep, ROOMS.indexOf(r), 'other keys untouched');
}
const ser = JSON.stringify(Memory);
assert.ok(ser.indexOf('liveStructSnapshot') < 0 && ser.indexOf('liveRoadSnapshot') < 0, 'not serialized');
for (const id of snapShards) {
    assert.ok(db[id].length < 95000);
    const d = JSON.parse(db[id]);
    for (const r in d.p) if (ORIG[r]) assert.strictEqual(JSON.stringify(d.p[r].liveStructSnapshot), ORIG[r].s);
}
assert.strictEqual(saveThrows, 0);

// ---- B. idle = no writes; a new field via the setter is persisted ----
M.snapStore.stats();
for (let i = 0; i < 30; i++) runTick(t++);
assert.strictEqual(M.snapStore.stats().dirtyWrites, 0, 'no idle writes');
Memory.rooms.X1.liveStructSnapshot = ['tower@5,5'];
for (let i = 0; i < 4; i++) runTick(t++);
assert.deepStrictEqual(JSON.parse(db[sx.r.X1]).p.X1.liveStructSnapshot, ['tower@5,5'], 'setter write persisted');
assert.ok(M.planRoads.mayRemoveBuilt(room(ROOMS[0]), {structureType: 'tower', pos: {x: 0, y: (0 * 7 + 0) % 50}}, 'test') === false, 'snapshotted tower kept');

// ---- C. reset with snapshot shards NOT loaded: keep everything, create nothing ----
const saved = JSON.parse(JSON.stringify(Memory));
M = fresh();
global.Memory = saved;
activeDb = [69, 70, ...planShards];
{
    const save = startTick(t++);
    M['module.segmentManager'].retrieveIntel();
    M['module.segmentManager'].retrievePathing();
    M.planStore.tick();
    M.snapStore.tick();
    const r = ROOMS[3];
    assert.strictEqual(M.planStore.anyNotReady(), false, 'plans loaded');
    assert.strictEqual(M.snapStore.ready(r), false, 'snapshots not ready');
    assert.strictEqual(M.snapStore.anyNotReady(), true, 'planner gate closed');
    assert.strictEqual(Memory.rooms[r].liveStructSnapshot, undefined);
    const memBefore = JSON.stringify(Memory);
    // Anything not in the snapshot would normally be removable; not loaded => keep.
    assert.strictEqual(M.planRoads.mayRemoveBuilt(room(r), {structureType: 'extension', pos: {x: 49, y: 49}}, 'test'), false, 'keep while not loaded');
    assert.strictEqual(M.planRoads.mayRemoveBuilt(room(r), {structureType: 'road', pos: {x: 49, y: 49}}, 'test'), false, 'keep road while not loaded');
    assert.strictEqual(M.planRoads.rememberLiveRoads(room(r)).size, 0, 'no new road snapshot taken');
    assert.deepStrictEqual(M.planRoads.keepLiveRoadsInPacked(room(r), [5]), [5], 'road plan untouched');
    Memory.rooms[r].liveStructSnapshot = ['spawn@1,1'];
    assert.strictEqual(Memory.rooms[r].liveStructSnapshot, undefined, 'setter refuses');
    assert.strictEqual(JSON.stringify(Memory), memBefore, 'Memory untouched');
    M.planStore.flush();
    M.snapStore.flush();
    assert.ok(Object.keys(RawMemory.segments).every((k) => +k < 45 || +k > 49), 'no snapshot shard written while not loaded');
    M['module.segmentManager'].pinActive();
    save();
    assert.ok(snapShards.every((id) => activeDb.includes(id)), 'snapshot shards requested: ' + activeDb);
    assert.ok(M.snapStore.stats().skipNotLoaded >= 4);
}
runTick(t++);
assert.strictEqual(M.snapStore.anyNotReady(), false, 'loaded next tick');
for (const r of ROOMS) assert.strictEqual(JSON.stringify(Memory.rooms[r].liveStructSnapshot), ORIG[r].s, 'reloaded ' + r);
// With the snapshot loaded, an unknown extension is removable again (original behavior).
assert.strictEqual(M.planRoads.mayRemoveBuilt(room(ROOMS[3]), {structureType: 'extension', pos: {x: 49, y: 49}}, 'test'), true);

// ---- D. boot: both stores' shards fit the 10 slots or load a tick later ----
M = fresh();
global.Memory = JSON.parse(JSON.stringify(Memory));
activeDb = [];
runTick(t++, {boot: true});
assert.ok(activeDb.length <= 10, 'cap');
runTick(t++);
runTick(t++);
assert.strictEqual(M.planStore.anyNotReady(), false);
assert.strictEqual(M.snapStore.anyNotReady(), false, 'snapshots ready within two ticks');
assert.strictEqual(saveThrows, 0);

// ---- E. a room missing from its shard stays blocked; that shard is never rewritten ----
{
    const victim = ROOMS[2];
    const id = sx.r[victim] != null ? Memory._snapSeg.r[victim] : null;
    const d = JSON.parse(db[id]);
    delete d.p[victim];
    db[id] = JSON.stringify(d);
    const bad = db[id];
    M = fresh();
    global.Memory = JSON.parse(JSON.stringify(Memory));
    activeDb = [];
    runTick(t++, {boot: true});
    runTick(t++);
    runTick(t++);
    assert.strictEqual(M.snapStore.ready(victim), false);
    assert.strictEqual(M.snapStore.anyNotReady(), true, 'planner paused');
    assert.strictEqual(M.planRoads.mayRemoveBuilt(room(victim), {structureType: 'tower', pos: {x: 40, y: 40}}, 'x'), false);
    for (let i = 0; i < 10; i++) runTick(t++);
    assert.strictEqual(db[id], bad, 'not rewritten');
    const fix = JSON.parse(db[id]);
    fix.p[victim] = {liveStructSnapshot: JSON.parse(ORIG[victim].s), liveExtSnapshot: JSON.parse(ORIG[victim].e), liveRoadSnapshot: JSON.parse(ORIG[victim].r)};
    db[id] = JSON.stringify(fix);
    M = fresh();
    global.Memory = JSON.parse(JSON.stringify(Memory));
    activeDb = [];
    runTick(t++, {boot: true});
    runTick(t++);
    runTick(t++);
    assert.strictEqual(M.snapStore.anyNotReady(), false);
}

// ---- F. restore puts every field back into Memory; segments kept ----
Memory._snapSeg.restore = 1;
runTick(t++);
const s2 = JSON.parse(JSON.stringify(Memory));
for (const r of ROOMS) {
    assert.strictEqual(JSON.stringify(s2.rooms[r].liveStructSnapshot), ORIG[r].s, 'restored ' + r);
    assert.strictEqual(JSON.stringify(s2.rooms[r].liveRoadSnapshot), ORIG[r].r);
}
assert.strictEqual(M.snapStore.restoreStatus().inMemory, 25);
const keep = snapShards.map((id) => db[id]);
for (let i = 0; i < 5; i++) runTick(t++);
assert.deepStrictEqual(snapShards.map((id) => db[id]), keep, 'segments kept');
assert.strictEqual(saveThrows, 0);
console.log(`snap-store-harness: ok (Memory ${before} -> ${ser.length}; shards ${snapShards.join(',')})`);
