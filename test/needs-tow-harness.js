'use strict';

/*
 * Harness for the tow scan gate (towNeedCandidate) used by assignTowsForRoom.
 * Run with: node test/needs-tow-harness.js
 */

const path = require('path');
const assert = require('assert');

global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.CLAIM = 'claim';
global.Game = {time: 100};

const pathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));
const {needsTow, towNeedCandidate} = pathUtils;

let bodyCalls = 0;
let idSeq = 0;

function makeCreep(parts, memory, extra) {
    const body = parts.map(type => ({type, hits: 100}));
    const count = type => body.filter(p => p.type === type).length;
    return Object.assign({
        id: 'c' + (++idSeq),
        name: 'test' + idSeq,
        body,
        memory: memory || {},
        className: undefined,
        getActiveBodyparts(type) { return count(type); },
        hasActiveBodyparts(type) { bodyCalls++; return count(type) > 0; },
    }, extra || {});
}

const WORK_15 = Array(15).fill('work');
const DEST = {x: 10, y: 10, roomName: 'W1N1'};

// [label, body parts, memory, extra]
const fixtures = [
    ['hauler carry only', ['carry', 'carry', 'carry'], {role: 'hauler'}, {}],
    ['hauler carry+move', ['carry', 'carry', 'move'], {role: 'hauler'}, {}],
    ['travelling 15W1C1M harvester', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester'}, {}],
    ['15W1C1M harvester onContainer', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', onContainer: true}, {}],
    ['15W1C1M harvester inPlace', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', inPlace: true}, {}],
    ['15W1C1M harvester inPosition', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', inPosition: true}, {}],
    ['5W1C3M harvester', ['work', 'work', 'work', 'work', 'work', 'carry', 'move', 'move', 'move'], {role: 'stationaryHarvester'}, {}],
    ['HEAL creep no MOVE', [...WORK_15, 'carry', 'heal'], {role: 'stationaryHarvester'}, {}],
    ['power creep no MOVE', ['carry', 'carry'], {role: 'powerHauler'}, {className: 'operator'}],
    ['empty body', [], {role: 'hauler'}, {}],
];

function oldAccepted(creep) {
    // Original loop: needsTow(creep) && memory.towDestination
    return needsTow(creep) && !!creep.memory.towDestination;
}

function withDest(mem, dest) {
    const out = Object.assign({}, mem);
    if (dest) out.towDestination = Object.assign({}, DEST);
    return out;
}

function test(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
        return true;
    } catch (e) {
        console.log('FAIL ' + name + ': ' + e.message);
        return false;
    }
}

// Mirrors the assignTowsForRoom scan: busyTrucks from memory.trailer, then gate.
function collect(creeps, gate) {
    const busy = [];
    const trailers = [];
    for (const creep of creeps) {
        if (creep.memory.trailer) busy.push(creep.id);
        if (!gate(creep)) continue;
        trailers.push(creep.id);
    }
    return {busy: busy.sort(), trailers: trailers.sort()};
}

const results = [];

results.push(test('towNeedCandidate matches old needsTow + towDestination on every fixture', () => {
    for (const [label, parts, mem, extra] of fixtures) {
        for (const dest of [false, true]) {
            const creep = makeCreep(parts, withDest(mem, dest), extra);
            assert.strictEqual(towNeedCandidate(creep), oldAccepted(creep),
                `${label} dest=${dest}`);
        }
    }
}));

results.push(test('known tow decisions', () => {
    const travelling = makeCreep([...WORK_15, 'carry', 'move'], withDest({role: 'stationaryHarvester'}, true));
    assert.strictEqual(towNeedCandidate(travelling), true);
    const parked = makeCreep([...WORK_15, 'carry', 'move'], withDest({role: 'stationaryHarvester', onContainer: true}, true));
    assert.strictEqual(towNeedCandidate(parked), false);
    const hauler = makeCreep(['carry', 'carry', 'carry'], withDest({role: 'hauler'}, true));
    assert.strictEqual(towNeedCandidate(hauler), true);
    const power = makeCreep(['carry', 'carry'], withDest({role: 'powerHauler'}, true), {className: 'operator'});
    assert.strictEqual(towNeedCandidate(power), false);
}));

results.push(test('no body check for creeps without towDestination', () => {
    const before = bodyCalls;
    for (const [, parts, mem, extra] of fixtures) {
        towNeedCandidate(makeCreep(parts, withDest(mem, false), extra));
    }
    assert.strictEqual(bodyCalls, before, 'hasActiveBodyparts was called');
}));

results.push(test('body check still runs for creeps with towDestination', () => {
    const before = bodyCalls;
    towNeedCandidate(makeCreep(['carry', 'carry'], withDest({role: 'hauler'}, true)));
    assert.ok(bodyCalls > before);
}));

results.push(test('scan collects same trailers and busyTrucks as old loop', () => {
    const creeps = [];
    for (const [, parts, mem, extra] of fixtures) {
        for (const dest of [false, true]) {
            creeps.push(makeCreep(parts, withDest(mem, dest), extra));
        }
    }
    // A truck already paired with a trailer.
    const paired = makeCreep(['carry', 'move'], {role: 'hauler', trailer: 'x'});
    creeps.push(paired);

    const oldRes = collect(creeps, oldAccepted);
    const newRes = collect(creeps, towNeedCandidate);
    assert.deepStrictEqual(newRes.trailers, oldRes.trailers);
    assert.deepStrictEqual(newRes.busy, oldRes.busy);
    assert.ok(newRes.trailers.length > 0, 'expected at least one trailer');
    assert.ok(newRes.busy.includes(paired.id), 'paired truck should be busy');
}));

const failures = results.filter(ok => !ok).length;
if (failures) {
    console.log(failures + ' test(s) failed');
    process.exit(1);
}
console.log('All ' + results.length + ' tests passed');
