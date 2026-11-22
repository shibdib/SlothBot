'use strict';

/*
 * Harness for needsTow() slow stationary harvester tow rule.
 * Run with: node test/tow-slow-harvester-harness.js
 */

const path = require('path');
const assert = require('assert');

// Body-part constants used by pathUtils at call time.
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.CLAIM = 'claim';

const {needsTow} = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

function makeCreep(parts, memory, extra) {
    const body = parts.map(type => ({type, hits: 100}));
    const count = type => body.filter(p => p.type === type).length;
    return Object.assign({
        name: 'test',
        body,
        memory: memory || {},
        className: undefined,
        getActiveBodyparts(type) { return count(type); },
        hasActiveBodyparts(type) { return count(type) > 0; },
    }, extra || {});
}

const WORK_15 = Array(15).fill('work');
const cases = [
    {
        name: '0-MOVE creep is towed',
        creep: makeCreep(['carry', 'carry', 'carry'], {role: 'hauler'}),
        expected: true,
    },
    {
        name: '15W1C1M stationaryHarvester travelling is towed',
        creep: makeCreep([...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester'}),
        expected: true,
    },
    {
        name: '15W1C1M stationaryHarvester with onContainer set is not towed',
        creep: makeCreep([...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', onContainer: true}),
        expected: false,
    },
    {
        name: '1-MOVE hauler is not towed',
        creep: makeCreep(['carry', 'carry', 'move'], {role: 'hauler'}),
        expected: false,
    },
    {
        name: '5W1C3M stationaryHarvester is not towed',
        creep: makeCreep(['work', 'work', 'work', 'work', 'work', 'carry', 'move', 'move', 'move'], {role: 'stationaryHarvester'}),
        expected: false,
    },
    {
        name: 'creep with HEAL is not towed',
        creep: makeCreep([...WORK_15, 'carry', 'move', 'heal'], {role: 'stationaryHarvester'}),
        expected: false,
    },
];

let failures = 0;
for (const c of cases) {
    let actual;
    try {
        actual = needsTow(c.creep);
    } catch (e) {
        actual = e;
    }
    try {
        assert.strictEqual(actual, c.expected);
        console.log('PASS ' + c.name);
    } catch (e) {
        failures++;
        console.log('FAIL ' + c.name + ' (expected ' + c.expected + ', got ' + actual + ')');
    }
}

if (failures) {
    console.log(failures + ' test(s) failed');
    process.exit(1);
}
console.log('All ' + cases.length + ' tests passed');
