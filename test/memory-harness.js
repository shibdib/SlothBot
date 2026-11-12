/*
 * Node checks for Memory stringify gating and plan slimming.
 * Run: node test/memory-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const persist = require(path.join(__dirname, '../default/modules/module.memoryPersist.js'));
const pack = require(path.join(__dirname, '../default/modules/module.memPack.js'));
const pathUtils = require(path.join(__dirname, '../default/modules/pathFinder/pathUtils.js'));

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

    assert.strictEqual(persist.statsWriteDue(40, 50, true, 20), true);
    assert.strictEqual(persist.statsWriteDue(41, 50, true, 20), false);
    assert.strictEqual(persist.statsWriteDue(40, 5, true, 20), false, 'stats stay quiet for 10 ticks after reset');
    assert.strictEqual(persist.statsWriteDue(40, 50, false, 20), false);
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

function hexId(n) {
    const head = (Math.imul(n, 0x9e3779b1) >>> 0).toString(16).padStart(8, '0').slice(-8);
    const mid = (Math.imul(n, 0x85ebca6b) >>> 0).toString(16).padStart(8, '0').slice(-8);
    const tail = (n >>> 0).toString(16).padStart(8, '0').slice(-8);
    return head + mid + tail;
}

function jsonRoundTrip(value) {
    return JSON.parse(JSON.stringify(value));
}

function testPackRoundTrip() {
    pack._resetForTest();
    const ids = [
        '59f1a51382100e1594f3def7',
        'aaaaaaaaaaaaaaaaaaaaaaaa',
        '000000000000000000000000',
        'ffffffffffffffffffffffff',
        hexId(1),
        hexId(99991),
    ];
    for (let n = 0; n < 80; n++) ids.push(hexId(100000 + n * 17));
    for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const packed = pack.packId(id);
        assert.ok(packed.length >= 6 && packed.length <= 12, 'packed id length for ' + id);
        assert.strictEqual(pack.unpackId(packed), id);
        assert.strictEqual(pack.unpackId(jsonRoundTrip(packed)), id, 'json ate id ' + id);
        assert.notStrictEqual(packed.length, 24);
    }
    const list = [ids[0], ids[1], ids[3]];
    const packedList = pack.packIdList(list);
    assert.deepStrictEqual(pack.unpackIdList(jsonRoundTrip(packedList)), list);

    const rooms = ['W0N0', 'E0S0', 'W17N64', 'E64S64', 'W99N99', 'E99S99', 'W10N10', 'E12S3'];
    for (let r = 0; r < rooms.length; r++) {
        assert.strictEqual(pack.unpackRoomName(jsonRoundTrip(pack.packRoomName(rooms[r]))), rooms[r]);
    }
    for (let x = 0; x < 50; x += 7) {
        for (let y = 0; y < 50; y += 3) {
            const coord = {x: x, y: y};
            assert.deepStrictEqual(pack.unpackCoord(jsonRoundTrip(pack.packCoord(coord))), coord);
            const pos = {x: x, y: y, roomName: rooms[(x + y) % rooms.length]};
            assert.deepStrictEqual(pack.unpackPos(jsonRoundTrip(pack.packPos(pos))), pos);
        }
    }
    // The old +65 coord encoding emits a backslash at x=0, y=27.
    assert.deepStrictEqual(pack.unpackCoord(jsonRoundTrip(pack.packCoord({x: 0, y: 27}))), {x: 0, y: 27});
    const tiles = [];
    for (let n = 0; n < 2500; n += 9) tiles.push(n);
    tiles.push(2499);
    assert.deepStrictEqual(pack.unpackTileNums(jsonRoundTrip(pack.packTileNums(tiles))), tiles);
    assert.strictEqual(pack.packTileNums([2500]), null, 'an out-of-range tile is not packed');
    assert.strictEqual(pack.packId('not-an-id'), 'not-an-id');
    assert.strictEqual(pack.packPos({x: 1, y: 2, roomName: 'nope', extra: 1}), null);

    const positions = [
        {x: 1, y: 2, roomName: 'W17N64'},
        {x: 48, y: 21, roomName: 'E99S99'},
    ];
    assert.deepStrictEqual(pack.unpackPosList(jsonRoundTrip(pack.packPosList(positions))), positions);
}

function testLazyCache() {
    pack._resetForTest();
    const id = '59f1a51382100e1594f3def7';
    const packedId = pack.packId(id);
    const mem = {containerID: packedId, role: 'remoteHarvester', note: 'keep'};
    assert.strictEqual(pack.cacheStats().idMisses, 0);
    assert.strictEqual(pack.readId(mem, 'containerID'), id);
    assert.strictEqual(mem.containerID, id, 'the unpacked id stays on the object');
    const misses = pack.cacheStats().idMisses;
    const other = {containerID: packedId};
    assert.strictEqual(pack.readId(other, 'containerID'), id);
    assert.ok(pack.cacheStats().idHits >= 1, 'the second creep reuses the heap cache');
    assert.strictEqual(pack.cacheStats().idMisses, misses);
    assert.strictEqual(other.note, undefined);
    assert.strictEqual(mem.note, 'keep');

    const live = {target: id, source: 'zzzz', role: 'hauler'};
    pack.compressMemory({creeps: {d: live}, rooms: {}});
    assert.strictEqual(live.target, packedId, 'a save packs the id in place');
    assert.strictEqual(live.source, 'zzzz', 'a non-id string is not rewritten');
    const saved = jsonRoundTrip(live);
    assert.strictEqual(saved.target, packedId);
    assert.strictEqual(saved.role, 'hauler');
    pack.adoptMemory({creeps: {d: saved}});
    assert.strictEqual(saved.target, id, 'adopt restores a plain id');
    assert.strictEqual(Object.getOwnPropertyDescriptor(saved, 'target').get, undefined);
}

function buildEmpire() {
    const memory = {
        creeps: {},
        rooms: {},
        _banker: {marketHub: 'W10N10'},
        _funnelRoom: 'W11N10',
        keepMe: {token: 'do-not-touch', n: 7},
        segmentsNotMemory: {30: '{"grafana":1}', 31: [1, 2], 32: {v: 'm32'}},
    };
    for (let r = 0; r < 25; r++) {
        const plan = fillPlan(emptyPlan(), 180, 160, 60);
        plan.anchors.towers = [];
        for (let t = 0; t < 6; t++) plan.anchors.towers.push({x: 10 + t, y: 12});
        plan.anchors.lab = {x: 20, y: 22};
        const name = 'W' + (10 + r) + 'N' + (10 + (r % 5));
        const struct = {};
        for (let s = 0; s < 2; s++) {
            struct[hexId(20000 + r * 20 + s)] = {
                container: hexId(30000 + r * 20 + s),
                link: hexId(40000 + r * 20 + s),
                distanceToHub: 8 + s,
                accessReserved: {x: 12, y: 14 + s},
                custom: 'src-' + s,
            };
        }
        for (let lab = 0; lab < 10; lab++) {
            struct[hexId(50000 + r * 20 + lab)] = {
                neededBoost: 'XGH2O', amount: 3000, requested: 1000 + lab, paused: false,
            };
        }
        memory.rooms[name] = {
            plan: plan,
            colonyProfile: {role: r === 24 ? 'frontier' : 'core', hull: false, tick: 1000},
            _ed: 'aa,bb,cc',
            _edT: 1000,
            _structureMemory: struct,
            bunkerHub: {x: 25, y: 25},
            labHub: {x: 20, y: 22},
            thoriumPos: {x: 8, y: 40, roomName: name},
            hubLink: hexId(70000 + r),
            controllerLink: hexId(71000 + r),
            extractorContainer: hexId(72000 + r),
            towerHubs: plan.anchors.towers.map(function (t) { return {x: t.x, y: t.y}; }),
            note: 'keep-me-' + r,
        };
    }
    for (let c = 0; c < 350; c++) {
        const mem = creepMem(c);
        mem.assignedSource = hexId(c + 1);
        mem.other.source = hexId(1000 + c);
        if (c % 7 === 0) mem.containerID = hexId(5000 + c);
        if (c % 11 === 0) mem.sitePos = {x: c % 49, y: 10, roomName: mem.colony};
        if (c % 13 === 0) mem.squadBreach = '59f1a51382100e1594f3def7';
        if (c < 25) {
            mem.role = 'hubManager';
            mem.other.hubSpawns = [hexId(8000 + c), hexId(8100 + c)];
            mem.other.hubExts = [];
            for (let e = 0; e < 8; e++) mem.other.hubExts.push(hexId(9000 + c * 10 + e));
            mem.other.hubTowers = [hexId(12000 + c), hexId(12100 + c), hexId(12200 + c)];
            mem.other.hubPower = hexId(14000 + c);
            mem.other.note = 'hub-' + c;
        }
        mem.mystery = {foo: c};
        memory.creeps['creep' + c] = mem;
    }
    return memory;
}

function testMigrationAndSize() {
    const memory = buildEmpire();
    const roads = memory.rooms.W10N10.plan.layers.roads.packed.slice();
    const ramparts = memory.rooms.W10N10.plan.layers.ramparts.packed.slice();
    const sourceKey = Object.keys(memory.rooms.W10N10._structureMemory)[0];
    const source = memory.rooms.W10N10._structureMemory[sourceKey];
    const container = source.container;
    const access = {x: source.accessReserved.x, y: source.accessReserved.y};
    const creep0 = memory.creeps.creep0.assignedSource;
    const creep0Source = memory.creeps.creep0.other.source;
    const creep0Exts = memory.creeps.creep0.other.hubExts.slice();
    const sitePos = {x: memory.creeps.creep11.sitePos.x, y: memory.creeps.creep11.sitePos.y,
        roomName: memory.creeps.creep11.sitePos.roomName};
    const hubLink = memory.rooms.W10N10.hubLink;
    const segments = JSON.stringify(memory.segmentsNotMemory);

    for (const name in memory.rooms) persist.slimPlan(memory.rooms[name].plan);
    const slimLen = JSON.stringify(memory).length;

    function medianStringify(value, n) {
        const samples = [];
        for (let i = 0; i < n; i++) {
            const t = process.hrtime.bigint();
            JSON.stringify(value);
            samples.push(Number(process.hrtime.bigint() - t) / 1e6);
        }
        samples.sort(function (a, b) { return a - b; });
        return samples[(samples.length / 2) | 0];
    }
    const beforeMs = medianStringify(memory, 8);

    assert.strictEqual(memory._memPack, undefined, 'the fixture starts unpacked');
    assert.strictEqual(memory.keepMe.token, 'do-not-touch');

    pack.compressMemory(JSON.parse(JSON.stringify(memory)));
    const compressStarted = process.hrtime.bigint();
    pack.compressMemory(memory);
    const compressMs = Number(process.hrtime.bigint() - compressStarted) / 1e6;
    const packedText = JSON.stringify(memory);
    const afterMs = medianStringify(memory, 8);
    const packedLen = packedText.length;
    const saved = slimLen - packedLen;
    assert.ok(saved > 40000, 'the 25-room fixture drops more than 40KB, delta ' + saved);
    assert.ok(packedLen < slimLen * 0.85, 'packed JSON is under 85% of the slim size');
    // Node's stringify of the short form should not be slower than the slim
    // form by more than noise. Screeps bills the driver's walk of that string.
    assert.ok(afterMs < beforeMs * 1.25, 'packed stringify stayed in range, '
        + afterMs.toFixed(2) + ' vs ' + beforeMs.toFixed(2));
    assert.strictEqual(memory.creeps.creep0.assignedSource === creep0, false, 'compress rewrites the stored id');
    assert.strictEqual(memory.keepMe.token, 'do-not-touch');

    const parsed = JSON.parse(packedText);
    assert.notStrictEqual(parsed.creeps.creep0.assignedSource, creep0);
    assert.strictEqual(parsed.keepMe.token, 'do-not-touch');
    assert.strictEqual(JSON.stringify(parsed.segmentsNotMemory), segments, 'segment-shaped keys are not packed');
    assert.strictEqual(parsed.rooms.W10N10.note, 'keep-me-0');
    assert.deepStrictEqual(parsed.creeps.creep0.mystery, memory.creeps.creep0.mystery);

    pack.adoptMemory(JSON.parse(packedText));
    const adoptStarted = process.hrtime.bigint();
    pack.adoptMemory(parsed);
    const adoptMs = Number(process.hrtime.bigint() - adoptStarted) / 1e6;
    assert.strictEqual(parsed._memPack.v, 1);
    assert.strictEqual(parsed.creeps.creep0.assignedSource, creep0);
    assert.strictEqual(parsed.creeps.creep0.other.source, creep0Source);
    assert.deepStrictEqual(parsed.creeps.creep0.other.hubExts, creep0Exts);
    assert.strictEqual(parsed.creeps.creep0.other.note, 'hub-0');
    assert.strictEqual(parsed.creeps.creep13.squadBreach, '59f1a51382100e1594f3def7');
    assert.deepStrictEqual(parsed.creeps.creep11.sitePos, sitePos);
    assert.deepStrictEqual(parsed.rooms.W10N10.plan.layers.roads.packed, roads);
    assert.deepStrictEqual(parsed.rooms.W10N10.plan.layers.ramparts.packed, ramparts);
    assert.deepStrictEqual(parsed.rooms.W10N10.bunkerHub, {x: 25, y: 25});
    assert.deepStrictEqual(parsed.rooms.W10N10.thoriumPos, {x: 8, y: 40, roomName: 'W10N10'});
    assert.strictEqual(parsed.rooms.W10N10.hubLink, hubLink);
    assert.strictEqual(parsed.rooms.W10N10._structureMemory[sourceKey].container, container);
    assert.strictEqual(parsed.rooms.W10N10._structureMemory[sourceKey].custom, 'src-0');
    assert.deepStrictEqual(parsed.rooms.W10N10._structureMemory[sourceKey].accessReserved, access);
    assert.strictEqual(parsed.rooms.W10N10.note, 'keep-me-0');
    assert.strictEqual(parsed.rooms.W34N14 && parsed.rooms.W34N14.colonyProfile.role, 'frontier');

    // A second save must not nest the packing. Stringify while getters are
    // installed would unpack, so the save tick packs in place first.
    pack.compressMemory(parsed);
    const again = JSON.parse(JSON.stringify(parsed));
    pack.adoptMemory(again);
    assert.strictEqual(again.creeps.creep0.assignedSource, creep0);
    assert.deepStrictEqual(again.rooms.W10N10.plan.layers.roads.packed, roads);
    assert.strictEqual(again._memPack.v, 1);

    console.log('memory fixture ' + slimLen + 'B slim, ' + packedLen + 'B packed, saved '
        + saved + 'B (' + ((saved / slimLen) * 100).toFixed(1) + '%), stringify '
        + beforeMs.toFixed(2) + 'ms -> ' + afterMs.toFixed(2) + 'ms, compress ' + compressMs.toFixed(2)
        + 'ms, adopt ' + adoptMs.toFixed(2) + 'ms');
}

function testFinishSeals() {
    persist._resetForTest();
    const id = hexId(42);
    const memory = {creeps: {a: {role: 'hauler', assignedSource: id, kept: true}}, rooms: {}};
    const raw = {_parsed: memory};
    const saved = persist.finishTick({
        time: 8000,
        used: 100,
        limit: 292,
        tickLimit: 500,
        bucket: 10000,
        sinceSave: 0,
        rawMemory: raw,
        memory: memory,
    });
    assert.strictEqual(saved, true);
    const text = JSON.stringify(memory);
    assert.ok(text.indexOf(id) < 0, 'a cold save stringifies the packed id');
    assert.ok(text.indexOf('kept') > 0);
    const parsed = JSON.parse(text);
    pack.adoptMemory(parsed);
    assert.strictEqual(parsed.creeps.a.assignedSource, id);
    assert.strictEqual(parsed.creeps.a.kept, true);
}

testGate();
testFinish();
testSlimAndSize();
testMoveHeap();
testPackRoundTrip();
testLazyCache();
testMigrationAndSize();
testFinishSeals();
console.log('memory harness ok');
