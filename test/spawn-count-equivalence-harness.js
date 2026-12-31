/*
 * The creep-count cache compares fields instead of building a string key per
 * creep per tick. Counts must be identical to the old code. Runs both versions
 * over 456 live creep memories (shardX, Nov 20 2026) across several ticks with
 * room changes, destination changes, squads, spawning and pending spawns.
 * Run: node test/spawn-count-equivalence-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'module.bodyGenerator') {
        return function BodyGenerator() {
            this.generateBody = function () { return {body: []}; };
        };
    }
    if (id === 'hcCombatAdapt') {
        return {
            launchPull: function () { return 0; },
            decayLevel: function (level) { return {level: level}; },
        };
    }
    return origRequire.apply(this, arguments);
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const MEMS = require(path.join(ROOT, 'test/fixtures/creeps-memory-20261120.json'));

function hash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h >>> 0;
}

function buildCreeps(tick) {
    const creeps = {};
    const byId = {};
    for (const name in MEMS) {
        const mem = JSON.parse(JSON.stringify(MEMS[name]));
        const h = hash(name);
        // Tick-varying edits that must invalidate the cached keys.
        if (tick >= 2 && h % 7 === 0 && mem.destination) mem.destination = 'E0N' + (h % 5);
        if (tick >= 3 && h % 11 === 0) mem.operation = mem.operation ? undefined : 'borderPatrol';
        if (tick >= 3 && h % 13 === 0 && mem.misc) mem.misc.loadout = 'melee';
        const atDest = mem.destination && ((h + tick) % 3 !== 0);
        const roomName = atDest ? mem.destination : (mem.colony || 'E1N1');
        const spawning = (h + tick) % 29 === 0;
        const creep = {
            name: name,
            id: 'id' + name,
            my: true,
            spawning: spawning,
            memory: mem,
            body: new Array(1 + (h % 50)),
            room: {name: roomName},
            ticksToLive: spawning ? undefined : 1 + ((h + tick * 17) % 1500),
        };
        creeps[name] = creep;
        byId[creep.id] = creep;
    }
    // A few live squads so the waitFor / sealed paths run on both sides.
    const names = Object.keys(creeps).filter(n => creeps[n].memory.role === 'longbowSquad' || creeps[n].memory.role === 'longbow');
    if (names.length >= 2) {
        const lead = creeps[names[0]];
        lead.memory.leader = true;
        lead.memory.misc = Object.assign({}, lead.memory.misc, {waitFor: 2, sealed: tick % 2 === 0, committedSize: 2});
        lead.memory.squadMembers = [creeps[names[1]].id];
        creeps[names[1]].memory.groupLeader = lead.id;
        creeps[names[1]].memory.misc = Object.assign({}, creeps[names[1]].memory.misc, {waitFor: 2});
        lead.memory.destination = lead.memory.destination || 'E9N9';
        lead.memory.operation = 'roomDenial';
    }
    return {creeps, byId};
}

function load(file) {
    const p = path.join(ROOT, file);
    delete require.cache[require.resolve(p)];
    return require(p);
}

function setGame(tick, world) {
    global.Game = {
        time: tick,
        creeps: world.creeps,
        rooms: {},
        map: {getRoomLinearDistance: function () { return 1; }},
        cpu: {getUsed: function () { return 0; }},
        getObjectById: function (id) { return world.byId[id] || null; },
    };
    global.Memory = {targetRooms: {}};
}

// Current entries are plain data holding absolute expiries; the pre-change
// fixture still carries minTTL fields. Both reduce to the same remaining TTL.
function entryTTL(e, expiryField, ttlField) {
    if (expiryField in e) {
        return e[expiryField] === Infinity ? Infinity : e[expiryField] - Game.time;
    }
    return e[ttlField];
}

function normCounts(counts) {
    const out = {};
    for (const k of Object.keys(counts).sort()) {
        const e = counts[k];
        out[k] = [e.count, entryTTL(e, 'minExpiry', 'minTTL'), e.bodyLen,
            entryTTL(e, 'minExpiryAtDest', 'minTTLAtDest'), e.bodyLenAtDest];
    }
    return JSON.stringify(out);
}

function normScan(scan) {
    const out = {};
    for (const colony of Object.keys(scan || {}).sort()) {
        const b = scan[colony];
        const row = {};
        for (const k of Object.keys(b).sort()) {
            const v = b[k];
            if (v instanceof Set) row[k] = Array.from(v).sort();
            else if (Array.isArray(v)) row[k] = v.map(c => c.name || c).sort();
            else if (v && typeof v === 'object') {
                const o = {};
                for (const kk of Object.keys(v).sort()) o[kk] = (v[kk] || []).map(c => c.name || c).sort();
                row[k] = o;
            } else row[k] = v;
        }
        out[colony] = row;
    }
    return JSON.stringify(out);
}

function normHarv(map) {
    const out = {};
    for (const k of Object.keys(map || {}).sort()) out[k] = map[k] && map[k].name;
    return JSON.stringify(out);
}

function forceFullRebuild(mod) {
    mod.invalidateCreepCountCache();
    mod.primeCreepCounts();
}

function normCache(cache) {
    return normCounts(cache.counts) + '|' + normScan(cache.remoteScan) + '|' + normHarv(cache.harvesterBySource);
}

function assertCacheEqual(label, incremental, full) {
    const a = normCache(incremental._cacheForTest());
    const b = normCache(full._cacheForTest());
    assert(a === b, label + ': incremental cache matches a full rebuild');
}

function advanceWorld(world) {
    for (const name in world.creeps) {
        const creep = world.creeps[name];
        if (!creep.spawning && typeof creep.ticksToLive === 'number') {
            creep.ticksToLive = Math.max(1, creep.ticksToLive - 1);
        }
    }
}

function addCreepToWorld(world, name, memory, roomName, ttl, bodyLen) {
    const creep = {
        name: name,
        id: 'id' + name,
        my: true,
        spawning: false,
        memory: memory,
        body: new Array(bodyLen || 10),
        room: {name: roomName},
        ticksToLive: ttl || 1000,
    };
    world.creeps[name] = creep;
    world.byId[creep.id] = creep;
    return creep;
}

const oldMod = load('test/fixtures/spawnCounts-pre-fieldcompare.js');
const newMod = load('default/modules/spawning/spawnCounts.js');
const fullMod = load('default/modules/spawning/spawnCounts.js');

let keyTotal = 0;
for (let tick = 1; tick <= 6; tick++) {
    const world = buildCreeps(tick);
    setGame(tick, world);
    // Same Game for both; each module keeps its own cache.
    oldMod.invalidateCreepCountCache();
    newMod.invalidateCreepCountCache();
    oldMod.primeCreepCounts();
    newMod.primeCreepCounts();
    if (tick === 4) {
        // Same-tick pending spawn path (fake creep without pos).
        const mem = {role: 'remoteHarvester', colony: 'E44S21', destination: 'E45S21', other: {source: 'srcX'}};
        oldMod.notePendingSpawn('rHaNew', JSON.parse(JSON.stringify(mem)), new Array(30), 'E44S21');
        newMod.notePendingSpawn('rHaNew', JSON.parse(JSON.stringify(mem)), new Array(30), 'E44S21');
    }
    const a = oldMod._cacheForTest();
    const b = newMod._cacheForTest();
    keyTotal = Object.keys(b.counts).length;
    assert(normCounts(a.counts) === normCounts(b.counts), 'tick ' + tick + ': counts identical to the old code');
    assert(normScan(a.remoteScan) === normScan(b.remoteScan), 'tick ' + tick + ': remote scan identical');
    assert(normHarv(a.harvesterBySource) === normHarv(b.harvesterBySource), 'tick ' + tick + ': harvesterBySource identical');
    // Public lookups agree too.
    for (const name of Object.keys(world.creeps).slice(0, 120)) {
        const m = world.creeps[name].memory;
        const args = [undefined, m.role, m.destination, m.operation, m.colony, m.assignment || (m.other && m.other.source)];
        assert(oldMod.getCreepCount.apply(null, args) === newMod.getCreepCount.apply(null, args), 'tick ' + tick + ' getCreepCount ' + name);
        // Reserver windows now include travel (replacementLeadTime); checked in the reserver section below.
        if (m.role !== 'reserver') {
            assert(oldMod.creepExpiringSoon.apply(null, args) === newMod.creepExpiringSoon.apply(null, args), 'tick ' + tick + ' creepExpiringSoon ' + name);
        }
    }
}
assert(keyTotal > 100, 'the fixture exercises many count keys, got ' + keyTotal);
assert(Object.keys(MEMS).length > 400, 'the fixture has the live creep set');

// Incremental cache: every mutation is compared against a full rebuild on
// the same Game.creeps + memory, including all count entry fields.
{
    const world = buildCreeps(1);
    let tick = 20;
    setGame(tick, world);
    forceFullRebuild(newMod);
    forceFullRebuild(fullMod);
    assertCacheEqual('incremental baseline', newMod, fullMod);

    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('stable set', newMod, fullMod);

    const spawnedName = 'cntIncSpawned';
    addCreepToWorld(world, spawnedName, {
        role: 'hauler', colony: 'E1N1', destination: 'E2N1', assignment: 'cntIncSrc',
    }, 'E2N1', 900, 12);
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('spawned creep', newMod, fullMod);

    delete world.creeps[spawnedName];
    delete world.byId['id' + spawnedName];
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('deleted creep', newMod, fullMod);

    const changedName = Object.keys(world.creeps).find(n => world.creeps[n].memory.role === 'hauler') || Object.keys(world.creeps)[0];
    const changedMem = world.creeps[changedName].memory;
    changedMem.role = 'cntIncRole';
    changedMem.destination = 'E7N7';
    changedMem.assignment = 'cntIncSrc';
    changedMem.colony = 'E8N8';
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('role/destination/assignment/colony changes', newMod, fullMod);

    changedMem.recycling = true;
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('recycling excluded', newMod, fullMod);

    changedMem.recycling = false;
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('recycling restored', newMod, fullMod);

    changedMem.idleMil = true;
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('idleMil excluded', newMod, fullMod);

    changedMem.idleMil = false;
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('idleMil restored', newMod, fullMod);

    const squadName = Object.keys(world.creeps).find(n => {
        const role = world.creeps[n].memory.role;
        return role === 'longbowSquad' || role === 'longbow';
    }) || changedName;
    const squadMem = world.creeps[squadName].memory;
    squadMem.misc = {waitFor: 2, sealed: true, committedSize: 99};
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('waitFor squad excluded', newMod, fullMod);

    squadMem.misc = {};
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('waitFor squad restored', newMod, fullMod);

    const beforeSameTick = normCache(newMod._cacheForTest());
    changedMem.role = 'cntIncSameTick';
    newMod.primeCreepCounts();
    assert(normCache(newMod._cacheForTest()) === beforeSameTick, 'second call in the same tick is a no-op');
    changedMem.role = 'cntIncRole';
}

// Ttl-only change, global reset, and recycle-then-delete stay equal to a full rebuild.
{
    const world = buildCreeps(2);
    let tick = 40;
    setGame(tick, world);
    forceFullRebuild(newMod);
    forceFullRebuild(fullMod);
    assertCacheEqual('ttl baseline', newMod, fullMod);

    const victim = Object.keys(world.creeps).find(n => !world.creeps[n].spawning) || Object.keys(world.creeps)[0];
    tick++;
    advanceWorld(world);
    world.creeps[victim].ticksToLive = 1400;
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('ttl-only change', newMod, fullMod);

    world.creeps[victim].memory.recycling = true;
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('victim recycling', newMod, fullMod);

    delete world.creeps[victim];
    delete world.byId['id' + victim];
    tick++;
    advanceWorld(world);
    setGame(tick, world);
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('victim deleted after recycling', newMod, fullMod);

    newMod.invalidateCreepCountCache();
    newMod.primeCreepCounts();
    forceFullRebuild(fullMod);
    assertCacheEqual('global reset', newMod, fullMod);
}

// Key cache follows a field change on the same creep.
{
    const world = buildCreeps(1);
    setGame(10, world);
    newMod.invalidateCreepCountCache();
    newMod.primeCreepCounts();
    const anyName = Object.keys(world.creeps).find(n => world.creeps[n].memory.role === 'hauler') || Object.keys(world.creeps)[0];
    const role = world.creeps[anyName].memory.role;
    world.creeps[anyName].memory.role = 'zzMoved';
    setGame(11, world);
    newMod.invalidateCreepCountCache();
    newMod.primeCreepCounts();
    const c = newMod._cacheForTest().counts;
    assert(c['zzMoved_noDest_noOp_noColony'] && c['zzMoved_noDest_noOp_noColony'].count === 1, 'a role change rebuilds that creep\'s keys');
    world.creeps[anyName].memory.role = role;
}

// Regression: a consecutive-tick update is incremental. It must not run a full
// rebuild and must not enumerate the counts object. An explicit invalidation
// must still rebuild, which proves the counters actually observe rebuilds.
{
    const world = buildCreeps(1);
    let tick = 60;
    setGame(tick, world);
    newMod.invalidateCreepCountCache();
    newMod.primeCreepCounts();

    tick++;
    advanceWorld(world);
    setGame(tick, world);
    const cache = newMod._cacheForTest();
    const rawCounts = cache.counts;
    let enumerations = 0;
    cache.counts = new Proxy(rawCounts, {
        ownKeys(target) {
            enumerations++;
            return Reflect.ownKeys(target);
        },
    });
    const before = Object.assign({}, newMod._testStatsForTest());
    newMod.primeCreepCounts();
    const after = Object.assign({}, newMod._testStatsForTest());
    const enumeratedOnTick = enumerations;
    cache.counts = rawCounts;

    assert(after.fullRebuilds === before.fullRebuilds,
        'consecutive tick does not call fullRebuildCreepCountCache');
    assert(after.countsScans === before.countsScans,
        'consecutive tick does not run the counts integrity scan');
    assert(enumeratedOnTick === 0, 'consecutive tick does not enumerate counts, got ' + enumeratedOnTick);

    forceFullRebuild(fullMod);
    assertCacheEqual('consecutive tick after regression capture', newMod, fullMod);

    // Count entries must read minTTL/minTTLAtDest from one shared prototype,
    // not allocate per-entry getter closures on every recompute.
    const sampleCounts = newMod._cacheForTest().counts;
    const sampleKey = Object.keys(sampleCounts)[0];
    const sample = sampleCounts[sampleKey];
    assert(sample && !Object.prototype.hasOwnProperty.call(sample, 'minTTL')
        && !Object.prototype.hasOwnProperty.call(sample, 'minTTLAtDest'),
        'count entries read minTTL from the shared prototype, not per-entry getters');

    newMod.invalidateCreepCountCache();
    const beforeInvalidate = newMod._testStatsForTest().fullRebuilds;
    newMod.primeCreepCounts();
    assert(newMod._testStatsForTest().fullRebuilds === beforeInvalidate + 1,
        'explicit invalidation still runs exactly one full rebuild');
}

// Rough speed check (informational; not a gate).
{
    const world = buildCreeps(1);
    const run = (mod) => {
        const t0 = process.hrtime.bigint();
        for (let t = 0; t < 300; t++) {
            setGame(100 + t, world);
            mod.invalidateCreepCountCache();
            mod.primeCreepCounts();
        }
        return Number(process.hrtime.bigint() - t0) / 1e6 / 300;
    };
    run(oldMod); run(newMod);
    const o = run(oldMod);
    const n = run(newMod);
    console.log(`per-tick rebuild (node, 456 creeps): old ${o.toFixed(3)} ms, new ${n.toFixed(3)} ms`);
}

// (c) reserver replacement window: replace when the incumbent at the destination
// is down to travel + spawn + margin. Healthy bodies and in-transit bodies do not queue one.
{
    const RES_BODY = 50;
    const mkReserver = (world, name, ttl, roomName) => {
        const c = {
            name: name, id: 'id' + name, my: true, spawning: false,
            memory: {role: 'reserver', colony: 'E1N1', destination: 'E2N1'},
            body: new Array(RES_BODY), room: {name: roomName},
            ticksToLive: ttl,
        };
        world.creeps[name] = c;
        world.byId[c.id] = c;
    };
    const reserverWorld = (tick, fill) => {
        const world = {creeps: {}, byId: {}};
        fill(world);
        setGame(tick, world);
        newMod.invalidateCreepCountCache();
        newMod.primeCreepCounts();
    };
    const lead = newMod.replacementLeadTime('reserver', RES_BODY, 'E1N1', 'E2N1');
    assert(lead === 3 * RES_BODY + 80, 'the reserver lead is spawn + overlap, got ' + lead);

    reserverWorld(500, (wd) => mkReserver(wd, 'rsHealthy', 1000, 'E2N1'));
    assert(newMod.creepExpiringSoon(undefined, 'reserver', 'E2N1', undefined, 'E1N1') === false,
        '(c) a healthy incumbent does not queue a replacement');

    reserverWorld(501, (wd) => mkReserver(wd, 'rsWindow', 230, 'E2N1'));
    assert(newMod.creepExpiringSoon(undefined, 'reserver', 'E2N1', undefined, 'E1N1') === true,
        '(c) an incumbent at spawn + overlap queues a replacement');
    assert(newMod.getCreepCount(undefined, 'reserver', 'E2N1', undefined, 'E1N1') === 1,
        '(c) the replacement window still counts exactly one incumbent');

    reserverWorld(502, (wd) => mkReserver(wd, 'rsTransit', 100, 'E1N1'));
    assert(newMod.creepExpiringSoon(undefined, 'reserver', 'E2N1', undefined, 'E1N1') === false,
        '(c) an in-transit body does not by itself queue another');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn-count-equivalence-harness ok');

// ---------------------------------------------------------------------------
// Consolidated duplicate harnesses (SB-300 audit). Each original file is kept
// verbatim under test/fixtures/consolidated/ (not a gate entry itself) and run
// here as its own node process from test/, exactly as the gate ran it before,
// so every original assertion still gates.
// ---------------------------------------------------------------------------
(function runConsolidatedHarnesses() {
    const __cPath = require('path');
    const __cSpawn = require('child_process').spawnSync;
    const __cNames = ["spawn-counts-consecutive-tick-harness.js","spawn-counts-no-full-rebuild-regression-harness.js","spawn-counts-steady-state-regression-harness.js"];
    const __cPreload = __cPath.join(__dirname, 'screeps-resolve.js');
    const __cArgs = require('fs').existsSync(__cPreload) ? ['-r', __cPreload] : [];
    let __cFailed = 0;
    for (const __cName of __cNames) {
        const __cFile = __cPath.join(__dirname, 'fixtures', 'consolidated', __cName);
        const __cRunner = __cPath.join(__dirname, 'fixtures', 'consolidated', 'run-as-test.js');
        const __cRes = __cSpawn(process.execPath, __cArgs.concat([__cRunner, __cFile, __cName]), {
            cwd: __cPath.join(__dirname, '..'), encoding: 'utf8', timeout: 55000,
        });
        const __cOut = String(__cRes.stdout || '') + String(__cRes.stderr || '');
        if (__cOut.trim()) console.log(__cOut.replace(/\s+$/, ''));
        if (__cRes.status === 0 && !__cRes.error) {
            console.log('PASS consolidated ' + __cName);
        } else {
            __cFailed++;
            console.log('FAIL consolidated ' + __cName + ' (status ' + __cRes.status + (__cRes.error ? ', ' + __cRes.error.message : '') + ')');
        }
    }
    if (__cFailed) process.exitCode = 1;
    else console.log('consolidated harnesses ok (' + __cNames.length + ')');
})();
