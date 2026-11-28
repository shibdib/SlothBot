/*
 * Unit tests for C3 owned-room field registry and shibMove entry switch.
 * Run: node --test test/path-fields-econ.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mock = require('./path-fields-mock');

const {localRequire, makeRoom, makeCreep, struct} = mock;
const pathField = localRequire('pathField');
const {getRoomTargets, matchRoomTarget, fieldEconEligible, tryFieldEcon, resetPathFields} = pathField;

const PATH_MOVE = path.join(mock.ROOT, 'default/modules/pathFinder/pathMove.js');
const pathMoveSrc = fs.readFileSync(PATH_MOVE, 'utf8');

function ownedBunker(name) {
    const room = makeRoom(name);
    room.storage = struct('storage', 25, 24, name);
    room.hub = {x: 25, y: 25, roomName: name};
    room.terminal = struct('terminal', 25, 26, name);
    room.factory = struct('factory', 26, 25, name);
    room.spawns = [struct('spawn', 24, 24, name)];
    room.extensions = [
        struct('extension', 23, 24, name),
        struct('extension', 24, 23, name),
        struct('extension', 23, 23, name),
    ];
    room.towers = [struct('tower', 20, 20, name), struct('tower', 30, 30, name)];
    room.labs = [struct('lab', 15, 15, name), struct('lab', 16, 15, name)];
    room.sources = [{pos: {x: 10, y: 10, roomName: name}}];
    room.containers = [struct('container', 10, 11, name)];
    room.mineral = {pos: {x: 40, y: 40, roomName: name}};
    room.extractor = struct('extractor', 40, 40, name);
    room.structures = [].concat(
        [room.storage, room.terminal, room.factory],
        room.spawns, room.extensions, room.towers, room.labs, room.containers, [room.extractor],
    );
    return room;
}

function keysOf(rec) {
    return rec.list.map((e) => e.key).sort();
}

test('registry keys stay stable across ticks while obstacles are unchanged', () => {
    resetPathFields();
    Game.time = 9000;
    const room = ownedBunker('W1N1');
    const first = getRoomTargets(room);
    assert.ok(first, 'owned room has a registry');
    const keys = keysOf(first);
    assert.deepEqual(keys, keysOf(getRoomTargets(room)), 'same tick returns the same keys');

    Game.time = 9001;
    const again = getRoomTargets(room);
    assert.deepEqual(keys, keysOf(again), 'next tick with the same structures keeps keys');

    assert.ok(keys.includes('storage'));
    assert.ok(keys.includes('hub'));
    assert.ok(keys.includes('terminal'));
    assert.ok(keys.includes('factory'));
    assert.ok(keys.includes('upgrade'));
    assert.ok(keys.includes('lab'));
    assert.ok(keys.includes('mineral'));
    assert.ok(keys.includes('source|10|10'));
    assert.ok(keys.includes('container|10|11'));
    assert.ok(keys.includes('tower|20|20'));
    assert.ok(keys.includes('tower|30|30'));
    assert.ok(keys.some((k) => k.startsWith('fill|')), 'spawn/extension fill cluster is registered');
    assert.equal(first.byKey.storage.range, 1);
    assert.equal(first.byKey.upgrade.range, 3);
    assert.equal(first.ver, again.ver);
});

test('registry keys survive an obstacle-version rebuild', () => {
    resetPathFields();
    Game.time = 9100;
    const room = ownedBunker('W2N2');
    const before = keysOf(getRoomTargets(room));
    const ver0 = getRoomTargets(room).ver;
    Game.time = 9101;
    room.structures.push(struct('constructedWall', 5, 5, 'W2N2'));
    const after = getRoomTargets(room);
    assert.notEqual(after.ver, ver0, 'structure add bumps roomObstacleVersion');
    for (let i = 0; i < before.length; i++) {
        assert.ok(after.byKey[before[i]], 'key ' + before[i] + ' still present after rebuild');
    }
});

test('entry switch excludes military, grouped, flee, and pathOnly creeps', () => {
    assert.match(pathMoveSrc, /pathFlagOn\('PATH_FIELDS_ECON'\)/);
    assert.match(pathMoveSrc, /!mem\.military/);
    assert.match(pathMoveSrc, /!mem\.grouped/);
    assert.match(pathMoveSrc, /COMBAT_ROLES\.includes\(mem\.role\)/);
    assert.match(pathMoveSrc, /!isSquadCreep\(creep\)/);
    assert.match(pathMoveSrc, /!pathOnly && !options\.flee && !options\.tunnel && !options\.portal/);
    const flagIdx = pathMoveSrc.indexOf("pathFlagOn('PATH_FIELDS_ECON')");
    const reqIdx = pathMoveSrc.indexOf("require('pathField')");
    assert.ok(flagIdx >= 0 && reqIdx > flagIdx, 'pathField.js loads only inside the econ flag');
    const arrivedIdx = pathMoveSrc.indexOf("notePath('arrived')");
    assert.ok(arrivedIdx >= 0 && flagIdx > arrivedIdx, 'econ switch is after the arrived check');
    const blockedIdx = pathMoveSrc.indexOf('moveBlocked');
    assert.ok(blockedIdx >= 0 && flagIdx > blockedIdx, 'econ switch is after moveBlocked');

    resetPathFields();
    Game.time = 9200;
    const room = ownedBunker('W3N3');
    const origin = {x: 10, y: 10, roomName: room.name};
    const target = {x: 25, y: 24, roomName: room.name};

    const mil = makeCreep('mil', 10, 10, room, {memory: {role: 'hauler', military: true}});
    assert.equal(fieldEconEligible(mil), false);
    assert.equal(tryFieldEcon(mil, origin, target, {range: 1}), false);

    const grouped = makeCreep('grp', 10, 10, room, {memory: {role: 'hauler', grouped: true}});
    assert.equal(fieldEconEligible(grouped), false);
    assert.equal(tryFieldEcon(grouped, origin, target, {range: 1}), false);

    const bow = makeCreep('bow', 10, 10, room, {memory: {role: 'longbow'}});
    assert.equal(fieldEconEligible(bow), false);

    const hauler = makeCreep('h1', 10, 10, room, {memory: {role: 'hauler'}});
    assert.equal(fieldEconEligible(hauler), true);
    assert.ok(matchRoomTarget(room, target, 1), 'storage heading matches a registry target');
});
