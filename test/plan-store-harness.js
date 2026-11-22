/*
 * Step 5: room plans in segments 40-49 (planStore). Migration with verified read-back,
 * reset reload, the "missing plan never re-plans" safety rule, dirty writes, restore.
 * Fake driver as in segment-broker-harness (driver runtime.js:191-195, 250-268).
 * Run: node test/plan-store-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', 'default');
const MAP = {
    'module.segmentManager': path.join(ROOT, 'modules/module.segmentManager.js'),
    planStore: path.join(ROOT, 'modules/roomPlanner/planStore.js'),
    planDoc: path.join(ROOT, 'modules/roomPlanner/planDoc.js'),
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
    if (MAP[req]) return MAP[req];
    return origResolve.call(this, req, ...rest);
};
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
const db = {};
let activeDb = [];
let saveThrows = 0;
let maxSaved = 0;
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
        if (requested) activeDb = requested;
    };
}

function fresh() {
    for (const k of Object.keys(MAP)) delete require.cache[MAP[k]];
    global._segBroker = undefined;
    global._planStore = undefined;
    return {sm: require(MAP['module.segmentManager']), ps: require(MAP.planStore), pd: require(MAP.planDoc)};
}

let mods = fresh();
// Seed intel/path so the broker's reset reads succeed.
for (let s = 0; s < 4; s++) db[s] = '{}';
db[69] = JSON.stringify({e: {}});
db[70] = '{}';
global.Memory = {intelVersion: 5, pathingVersion: 1, rooms: {}};
global.CACHE = {};
global.INTEL = {};

// 41 valid plan docs, 1.5-10 KB each (live sizes ~140 KB total).
const ROOMS = [];
const ORIG = {};
for (let i = 0; i < 41; i++) {
    const r = 'E' + (30 + i) + 'S' + (10 + (i % 7));
    ROOMS.push(r);
    const plan = mods.pd.createEmptyPlan({mode: 'bunker'});
    const n = 150 + ((i * 97) % 850);
    plan.layers.roads = {packed: Array.from({length: n}, (_, k) => (k * 37 + i) % 2500)};
    plan.anchors.hub = {x: 20 + (i % 5), y: 25};
    Memory.rooms[r] = {plan, other: i};
    ORIG[r] = JSON.stringify(plan);
}
const memBefore = JSON.stringify(Memory).length;

function runTick(t, opts) {
    const save = startTick(t);
    const {sm, ps} = mods;
    if (opts && opts.boot) {
        sm.init();
        save();
        return;
    }
    sm.init();
    sm.retrieveIntel();
    sm.retrievePathing();
    ps.tick();
    if (opts && opts.mid) opts.mid();
    sm.storeIntel();
    sm.storePathing();
    sm.storeAllyRequests();
    ps.flush();
    sm.pinActive();
    save();
}

// ---- A. migration: copy, verify byte-for-byte next tick, then delete the Memory key ----
activeDb = [0, 1, 2, 3, 69, 70];
let t = 1000;
runTick(t++);
// First tick: copied to segments, Memory keys still present.
assert.ok(ROOMS.every((r) => Object.getOwnPropertyDescriptor(Memory.rooms[r], 'plan').enumerable), 'Memory copy kept until verified');
for (let i = 0; i < 8; i++) runTick(t++);
const ix = Memory._planSeg;
assert.strictEqual(Object.keys(ix.m).length, 41, 'all 41 migrated: ' + Object.keys(ix.m).length);
for (const r of ROOMS) {
    const d = Object.getOwnPropertyDescriptor(Memory.rooms[r], 'plan');
    assert.ok(d && d.get && !d.enumerable, 'getter for ' + r);
    assert.strictEqual(JSON.stringify(Memory.rooms[r].plan), ORIG[r], 'heap plan unchanged ' + r);
}
const memAfter = JSON.stringify(Memory).length;
assert.ok(memBefore - memAfter > 100000, `Memory dropped ${memBefore} -> ${memAfter}`);
assert.ok(JSON.stringify(Memory).indexOf('"plan"') < 0, 'no plan in serialized Memory');
const shardIds = [...new Set(Object.values(ix.r))].sort();
assert.ok(shardIds.every((id) => id >= 40 && id <= 49), 'shards in 40-49: ' + shardIds);
for (const id of shardIds) {
    assert.ok(db[id].length < 95000, `shard ${id} ${db[id].length} bytes`);
    const d = JSON.parse(db[id]);
    for (const r in d.p) assert.strictEqual(JSON.stringify(d.p[r]), ORIG[r], 'segment copy ' + r);
}
assert.strictEqual(saveThrows, 0, 'save cap never exceeded');
assert.ok(maxSaved <= 10);

// ---- B. idle ticks write nothing; an in-place edit is written within a few ticks ----
mods.ps.stats();
for (let i = 0; i < 30; i++) runTick(t++);
assert.strictEqual(mods.ps.stats().dirtyWrites, 0, 'no writes when nothing changed');
Memory.rooms[ROOMS[5]].plan.anchors.hub.x = 33;
ORIG[ROOMS[5]] = JSON.stringify(Memory.rooms[ROOMS[5]].plan);
for (let i = 0; i < 20; i++) runTick(t++);
const st = mods.ps.stats();
assert.ok(st.dirtyWrites >= 1 && st.dirtyWrites <= 2, 'one dirty shard write: ' + st.dirtyWrites);
const seg5 = JSON.parse(db[ix.r[ROOMS[5]]]);
assert.strictEqual(JSON.stringify(seg5.p[ROOMS[5]]), ORIG[ROOMS[5]], 'edit persisted');
assert.strictEqual(st.verifyFail, 0);

// ---- C. SAFETY: global reset, plan shards not loaded -> no re-plan ----
const savedMem = JSON.parse(JSON.stringify(Memory));  // what the engine reloads
mods = fresh();
global.Memory = savedMem;
activeDb = [69, 70];                 // plan shards NOT loaded this tick
{
    const save = startTick(t++);
    mods.sm.retrieveIntel();
    mods.sm.retrievePathing();
    mods.ps.tick();
    const r = ROOMS[0];
    const room = {name: r, memory: Memory.rooms[r], controller: {my: true}};
    assert.strictEqual(mods.ps.ready(r), false, 'not ready');
    assert.strictEqual(mods.ps.anyNotReady(), true, 'planner gate closed');
    assert.strictEqual(Memory.rooms[r].plan, undefined, 'plan not visible yet');
    const before = JSON.stringify(Memory);
    assert.strictEqual(mods.pd.ensurePlan(room, {resync: true}), null, 'ensurePlan does not create a plan');
    assert.strictEqual(mods.pd.migrateFromLegacy(room), null, 'migrateFromLegacy refuses');
    assert.strictEqual(mods.pd.clearPlan(room), false, 'clearPlan refuses');
    Memory.rooms[r].plan = mods.pd.createEmptyPlan();   // a stray writer
    assert.strictEqual(Memory.rooms[r].plan, undefined, 'setter refuses while not loaded');
    assert.strictEqual(JSON.stringify(Memory), before, 'Memory untouched (no new plan, index unchanged)');
    assert.ok(mods.ps.has(r), 'cleanup keeps the room');
    mods.ps.flush();
    assert.ok(Object.keys(RawMemory.segments).every((k) => +k < 40 || +k > 49), 'no shard written while not loaded');
    mods.sm.pinActive();
    save();
    assert.ok(shardIds.every((id) => activeDb.includes(id)), 'shards requested for next tick: ' + activeDb);
    assert.ok(mods.ps.stats().skipNotLoaded >= 4, 'skips counted');
}
runTick(t++);
assert.strictEqual(mods.ps.anyNotReady(), false, 'loaded next tick');
for (const r of ROOMS) assert.strictEqual(JSON.stringify(Memory.rooms[r].plan), ORIG[r], 'reloaded ' + r);
{
    const room = {name: ROOMS[0], memory: Memory.rooms[ROOMS[0]], controller: {my: true}};
    const p = mods.pd.ensurePlan(room, {resync: false});
    assert.strictEqual(JSON.stringify(p), ORIG[ROOMS[0]], 'ensurePlan returns the stored plan, not a new one');
}

// ---- D. boot path: broker asks for the shards on the boot tick ----
mods = fresh();
global.Memory = JSON.parse(JSON.stringify(Memory));
activeDb = [];
runTick(t++, {boot: true});
assert.ok(shardIds.every((id) => activeDb.includes(id)), 'boot tick requests plan shards: ' + activeDb);
assert.ok(activeDb.length <= 10);
runTick(t++);
assert.strictEqual(mods.ps.anyNotReady(), false, 'plans ready on the first real tick');
assert.strictEqual(mods.ps.stats().loaded, 41);

// ---- E. a room missing from its shard stays blocked and its shard is never rewritten ----
{
    const victim = ROOMS[7];
    const id = Memory._planSeg.r[victim];
    const d = JSON.parse(db[id]);
    delete d.p[victim];
    db[id] = JSON.stringify(d);
    const bad = db[id];
    mods = fresh();
    global.Memory = JSON.parse(JSON.stringify(Memory));
    activeDb = [];
    runTick(t++, {boot: true});
    runTick(t++);
    assert.strictEqual(mods.ps.ready(victim), false, 'lost room blocked');
    assert.strictEqual(mods.ps.anyNotReady(), true, 'planner paused');
    assert.ok(mods.ps.stats().lost === 1);
    Memory.rooms[ROOMS.find((r) => Memory._planSeg.r[r] === id && r !== victim)].plan.meta.x = 1;
    for (let i = 0; i < 20; i++) runTick(t++);
    assert.strictEqual(db[id], bad, 'shard with a lost room is not rewritten');
    assert.ok(logs.some((l) => /planner paused/.test(l)));
    // put it back for the restore test
    const fix = JSON.parse(db[id]);
    fix.p[victim] = JSON.parse(ORIG[victim]);
    db[id] = JSON.stringify(fix);
    mods = fresh();
    global.Memory = JSON.parse(JSON.stringify(Memory));
    activeDb = [];
    runTick(t++, {boot: true});
    runTick(t++);
    assert.strictEqual(mods.ps.anyNotReady(), false);
}

// ---- F. new plan for a new room is adopted the same way ----
{
    const save0 = () => {};
    void save0;
    Memory.rooms.W1N1 = {plan: mods.pd.createEmptyPlan()};
    const s = JSON.stringify(Memory.rooms.W1N1.plan);
    for (let i = 0; i < 6; i++) runTick(t++);
    assert.ok(Memory._planSeg.m.W1N1, 'new room migrated');
    assert.strictEqual(JSON.stringify(Memory.rooms.W1N1.plan), s);
}

// ---- G. rollback: restore copies every plan back into Memory ----
Memory._planSeg.restore = 1;
runTick(t++);
assert.ok(Memory._planSeg.restored, 'restored');
const ser = JSON.parse(JSON.stringify(Memory));
for (const r of ROOMS) assert.ok(ser.rooms[r].plan && ser.rooms[r].plan.schema === 1, 'plan back in serialized Memory ' + r);
assert.strictEqual(mods.ps.restoreStatus().inMemory, 42);
const shardsAfter = shardIds.map((id) => db[id]);
for (let i = 0; i < 5; i++) runTick(t++);
assert.deepStrictEqual(shardIds.map((id) => db[id]), shardsAfter, 'segments kept as backup after restore');
assert.strictEqual(saveThrows, 0, 'save cap never exceeded');

console.log(`plan-store-harness: ok (Memory ${memBefore} -> ${memAfter} bytes, shards ${shardIds.join(',')} ${shardIds.map((id) => db[id].length).join('/')})`);
