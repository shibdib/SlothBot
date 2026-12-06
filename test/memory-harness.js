/*
 * Node checks for Memory stringify gating and plan slimming.
 * Run: node test/memory-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const persist = require(path.join(__dirname, '../default/modules/module.memoryPersist.js'));
const pathUtils = require(path.join(__dirname, '../default/modules/pathFinder/pathUtils.js'));
const cleanup = require(path.join(__dirname, '../default/modules/module.cleanup.js'));
const fs = require('fs');

function hot(over) {
    return Object.assign({
        time: 1000,
        used: 280,
        limit: 292,
        tickLimit: 500,
        bucket: 10000,
        sinceSave: 1,
        cooldown: false,
        pixel: false,
        statsWrite: false,
    }, over);
}

function testGate() {
    assert.strictEqual(persist.shouldSerialize(hot()), false, 'a hot tick inside the window skips');
    assert.strictEqual(persist.shouldSerialize(hot({sinceSave: persist.SAVE_EVERY})), true,
        'a hot tick still saves once the window is up');
    assert.strictEqual(persist.shouldSerialize(hot({used: 200, sinceSave: 1})), true,
        'a cold tick saves every time');
    assert.strictEqual(persist.shouldSerialize(hot({used: 470, sinceSave: 3})), false,
        'a near-timeout tick does not stringify');
    assert.strictEqual(persist.shouldSerialize(hot({used: 470, sinceSave: persist.SAVE_EVERY * 2})), true,
        'a near-timeout tick still saves once the longer window is up');
    assert.strictEqual(persist.shouldSerialize(hot({cooldown: true})), true, 'a cooldown tick saves');
    assert.strictEqual(persist.shouldSerialize(hot({pixel: true})), true, 'a pixel tick saves');
    assert.strictEqual(persist.shouldSerialize(hot({statsWrite: true})), true, 'the stats tick saves');
    assert.strictEqual(persist.shouldSerialize(hot({bucket: persist.LOW_BUCKET - 1})), true,
        'a low bucket saves');
    assert.strictEqual(persist.shouldSerialize(hot({bucket: persist.LOW_BUCKET})), false,
        'bucket at the floor does not force a hot save');

    const phase = persist.statsPhase(20);
    assert.strictEqual(persist.statsWriteDue(phase, 50, true, 20), true);
    assert.strictEqual(persist.statsWriteDue(phase + 1, 50, true, 20), false);
    assert.strictEqual(persist.statsWriteDue(phase, 5, true, 20), false, 'stats stay quiet for 10 ticks after reset');
    assert.strictEqual(persist.statsWriteDue(phase, 50, false, 20), false);
}

function testFinish() {
    persist._resetForTest();
    const raw = {_parsed: {creeps: {a: {role: 'hauler'}}}};
    const skipped = persist.finishTick(Object.assign(hot({time: 5000, used: 280}), {
        sinceSave: persist.sinceSave(5000),
        rawMemory: raw,
    }));
    assert.strictEqual(skipped, false, 'the first hot tick of a global skips');
    assert.strictEqual(raw._parsed, undefined, 'skipping deletes RawMemory._parsed');
    assert.strictEqual(persist.sinceSave(5000), 0);

    raw._parsed = {creeps: {}};
    const still = persist.finishTick(Object.assign(hot({time: 5004, used: 280}), {
        sinceSave: persist.sinceSave(5004),
        rawMemory: raw,
    }));
    assert.strictEqual(still, false);
    assert.strictEqual(raw._parsed, undefined);

    raw._parsed = {creeps: {}};
    const saved = persist.finishTick(Object.assign(hot({time: 5005, used: 280}), {
        sinceSave: persist.sinceSave(5005),
        rawMemory: raw,
    }));
    assert.strictEqual(saved, true, 'the fifth tick saves even while hot');
    assert.ok(raw._parsed, 'a save leaves _parsed for the engine');
    assert.strictEqual(persist.sinceSave(5006), 1);

    raw._parsed = {ok: 1};
    const cold = persist.finishTick(Object.assign(hot({time: 5006, used: 100}), {
        sinceSave: persist.sinceSave(5006),
        rawMemory: raw,
    }));
    assert.strictEqual(cold, true, 'a cold tick saves inside the window');
    assert.ok(raw._parsed);
}

function emptyPlan() {
    const layers = {};
    const names = ['spawn', 'extensions', 'corridors', 'specials', 'towers', 'core',
        'sources', 'controller', 'links', 'labs', 'mineral', 'roads', 'ramparts'];
    for (let i = 0; i < names.length; i++) {
        layers[names[i]] = {packed: null, rev: 0, access: null, extra: null};
    }
    return {
        schema: 1,
        mode: 'bunker',
        anchors: {hub: {x: 25, y: 25}, towers: [], lab: null, labPartial: false},
        layers: layers,
        meta: {
            migratedFrom: null,
            migratedTick: null,
            lastSyncTick: null,
            lastRun: null,
            lastFailures: [],
            layoutVersions: {},
            legacyVersions: {},
        },
    };
}

function fillPlan(plan, roads, ramparts, extensions) {
    const seq = (n) => {
        const out = [];
        for (let i = 0; i < n; i++) out.push((i * 17) % 2500);
        return out;
    };
    plan.layers.roads.packed = seq(roads);
    plan.layers.roads.rev = 3;
    plan.layers.ramparts.packed = seq(ramparts);
    plan.layers.ramparts.rev = 2;
    plan.layers.extensions.packed = seq(extensions);
    plan.layers.extensions.rev = 4;
    plan.layers.extensions.access = {ok: true};
    return plan;
}

function creepMem(i) {
    const room = 'W' + (10 + (i % 25)) + 'N10';
    return {
        role: i % 5 === 0 ? 'remoteHauler' : 'hauler',
        colony: room,
        assignedSource: 'a'.repeat(24),
        destination: 'W' + (11 + (i % 25)) + 'N10',
        other: {source: 'b'.repeat(24), remoteRoom: 'W12N10', pickupX: i % 40, pickupY: 20},
        military: false,
        operation: 'remote',
        canTow: true,
        assignment: 'W12N10',
    };
}

function testSlimAndSize() {
    const bare = emptyPlan();
    const before = JSON.stringify(bare).length;
    const removed = persist.slimPlan(bare);
    const after = JSON.stringify(bare).length;
    assert.ok(removed > 10, 'null plan fields are removed');
    assert.ok(before - after > 400, 'an empty plan drops more than 400 bytes, delta ' + (before - after));
    assert.strictEqual(bare.layers.roads.rev, 0, 'rev 0 stays');
    assert.ok(!('packed' in bare.layers.roads), 'null packed is gone');
    assert.ok(bare.layers.roads, 'the layer object stays so writers can assign packed');
    assert.deepStrictEqual(bare.meta.lastFailures, [], 'failure list stays');
    assert.strictEqual(bare.anchors.hub.x, 25);
    assert.ok(!('lab' in bare.anchors));

    const memory = {creeps: {}, rooms: {}, _banker: {marketHub: 'W10N10'}, _funnelRoom: 'W11N10'};
    for (let r = 0; r < 25; r++) {
        const plan = fillPlan(emptyPlan(), 180, 160, 60);
        memory.rooms['W' + (10 + r) + 'N' + (10 + (r % 5))] = {
            plan: plan,
            colonyProfile: {role: 'core', hull: false, tick: 1000},
            _ed: 'aa,bb,cc',
            _edT: 1000,
        };
    }
    for (let c = 0; c < 350; c++) memory.creeps['creep' + c] = creepMem(c);

    const rawLen = JSON.stringify(memory).length;
    let dropped = 0;
    for (const name in memory.rooms) dropped += persist.slimPlan(memory.rooms[name].plan);
    const slimLen = JSON.stringify(memory).length;
    assert.ok(rawLen > 80000, 'the 25-room fixture is large enough to matter, got ' + rawLen);
    assert.ok(rawLen - slimLen > 5000, 'slimming the fixture saves more than 5KB, delta ' + (rawLen - slimLen));
    assert.strictEqual(memory.rooms['W10N10'].plan.layers.roads.packed.length, 180);
    assert.ok(dropped > 0);

    const started = process.hrtime.bigint();
    const text = JSON.stringify(memory);
    const parsed = JSON.parse(text);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.strictEqual(parsed.creeps['creep0'].role, 'remoteHauler');
    console.log('memory fixture ' + rawLen + 'B raw, ' + slimLen + 'B slim, stringify+parse ' + ms.toFixed(2) + 'ms');
}

function testMoveHeap() {
    global.Game = {creeps: {live: {}}, powerCreeps: {op: {}}};
    pathUtils.setShibMove({name: 'live', memory: {}}, {path: '1'});
    pathUtils.setShibMove({name: 'dead', memory: {}}, {path: '222'});
    pathUtils.setShibMove({name: 'op', memory: {}}, {path: '3'});
    pathUtils.setShibSquadMove({name: 'gone', memory: {}}, {path: '4'});
    pathUtils.sweepMoveHeap();
    assert.ok(pathUtils.getShibMove({name: 'live'}), 'a living creep keeps its move state');
    assert.ok(pathUtils.getShibMove({name: 'op'}), 'a power creep keeps its move state');
    assert.strictEqual(pathUtils.getShibMove({name: 'dead'}), undefined, 'a dead creep leaves the move heap');
    assert.strictEqual(pathUtils.getShibSquadMove({name: 'gone'}), undefined);
    delete global.Game;
}

function testMemorySource() {
    const lastMemory = {creeps: {egg: {role: 'hauler'}}};
    const parsedRaw = {creeps: {}};
    assert.strictEqual(persist.memorySourceFor(lastMemory, 100, 102), 'heap',
        'a tick gap with the same global reuses the heap Memory');
    assert.strictEqual(persist.memorySourceFor(lastMemory, 100, 101), 'heap',
        'the next tick reuses the heap Memory');
    const picked = persist.memorySourceFor(lastMemory, 100, 102) === 'heap' ? lastMemory : parsedRaw;
    assert.ok(picked.creeps.egg, 'the reused Memory keeps a creep the parsed RawMemory lacks');
    assert.strictEqual(persist.memorySourceFor(undefined, 100, 102), 'raw',
        'a fresh global with no LastMemory parses RawMemory');
    assert.strictEqual(persist.memorySourceFor(lastMemory, 102, 102), 'raw',
        'the same tick does not reuse across a reparse');
    assert.strictEqual(persist.memorySourceFor(lastMemory, undefined, 102), 'raw',
        'no recorded tick means parse RawMemory');
}

function testSpawnEggCleanup() {
    global.ticksSinceLastGlobalReset = () => 99;
    global.Game = {
        time: 8,
        creeps: {},
        spawns: {Spawn1: {spawning: {name: 'egg1'}}, Spawn2: {spawning: null}},
    };
    global.Memory = {creeps: {egg1: {role: 'hauler', destination: 'W1N1'}, dead1: {role: 'hauler'}}};
    cleanup.cleanup();
    assert.ok(global.Memory.creeps.egg1, 'a spawning egg keeps its Memory');
    assert.strictEqual(global.Memory.creeps.dead1, undefined,
        'a dead name with no spawn and no live creep is still deleted');
    delete global.Game;
    delete global.Memory;
    delete global.ticksSinceLastGlobalReset;
}

function testEnsureRoleLog() {
    const src = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creep.js'), 'utf8');
    const line = src.split('\n').find((l) => l.indexOf('lost memory.role') !== -1) || '';
    assert.ok(line.indexOf("restored '${role}' from name") !== -1, 'the restore log keeps the role and name');
    assert.ok(line.indexOf('this.name') !== -1, 'the restore log keeps the creep name');
    assert.ok(line.indexOf('ticksSinceLastGlobalReset=${since}') !== -1,
        'the restore log includes ticksSinceLastGlobalReset');
}

testGate();
testFinish();
testSlimAndSize();
testMoveHeap();
testMemorySource();
testSpawnEggCleanup();
testEnsureRoleLog();
console.log('memory harness ok');
