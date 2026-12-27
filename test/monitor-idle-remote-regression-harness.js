'use strict';

// Regression harness for the idle-remote report (bug-20261222-190440008).
// Idle unparked remotes must still flag noHauler and sourceIdle. Parked remotes
// must not. Shared remotes must count each source and staff creep once.

const assert = require('assert');
const path = require('path');

const monitor = require(path.join(__dirname, '..', 'default', 'modules', 'module.monitor.js'));

let failed = 0;

function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function idleRow(extra) {
    return Object.assign({
        h: 0, sk: false, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    }, extra || {});
}

// Idle, unparked remote: must still be reported.
const idle = monitor.remoteWhy(idleRow());
check(idle.why.indexOf('noHauler') >= 0, 'idle unparked remote flags noHauler');
check(idle.why.indexOf('sourceIdle') >= 0, 'idle unparked remote flags sourceIdle');

// Parked by skip reason: no noHauler or sourceIdle.
const parkedSkip = monitor.remoteWhy(idleRow({skip: 'budget'}));
check(parkedSkip.why.indexOf('noHauler') < 0, 'parked (skip) remote does not flag noHauler');
check(parkedSkip.why.indexOf('sourceIdle') < 0, 'parked (skip) remote does not flag sourceIdle');

// Parked by flag: no noHauler or sourceIdle.
const parkedFlag = monitor.remoteWhy(idleRow({parked: true}));
check(parkedFlag.why.indexOf('noHauler') < 0, 'parked (flag) remote does not flag noHauler');
check(parkedFlag.why.indexOf('sourceIdle') < 0, 'parked (flag) remote does not flag sourceIdle');

// Parked remote keeps hostile and negativeNet.
const parkedHostile = monitor.remoteWhy(idleRow({parked: true, h: 2, samples: 5, net: -20}));
check(parkedHostile.why.indexOf('hostile') >= 0, 'parked remote keeps hostile');
check(parkedHostile.why.indexOf('negativeNet') >= 0, 'parked remote keeps negativeNet');

// Shared remote: two colonies, one source, miner in A and hauler in B.
const scan = {
    A: {
        harvesters: [{id: 'm1', room: {name: 'R'}, memory: {destination: 'R', other: {source: 's1'}}}],
        haulersBySource: {},
    },
    B: {
        harvesters: [],
        haulersBySource: {s1: [{id: 'h1', memory: {other: {remoteRoom: 'R', source: 's1'}}}]},
    },
};
const shared = monitor.mergeStaff ? monitor.mergeStaff(scan, ['A', 'B'], 'R', ['s1']) : null;
check(!!shared, 'mergeStaff is exported');
if (shared) {
    check(shared.known === true, 'shared remote staff is known');
    check(shared.active === 1, 'shared remote counts the mined source once');
    check(shared.covered === 1, 'shared remote covers the source across colonies');
    check(shared.haul === 1, 'shared remote counts the hauler once');
}

// Shared remote with a source listed twice: sources stay deduplicated.
const dupSources = monitor.mergeStaff ? monitor.mergeStaff(scan, ['A', 'B'], 'R', ['s1', 's1']) : null;
if (dupSources) {
    check(dupSources.active === 1 && dupSources.covered === 1, 'duplicate source id is not double counted');
}

// Shared remote, miner in A only: idle source is still reported when no miner is present.
const emptyScan = {A: {harvesters: [], haulersBySource: {}}, B: {harvesters: [], haulersBySource: {}}};
const emptyShared = monitor.mergeStaff ? monitor.mergeStaff(emptyScan, ['A', 'B'], 'R', ['s1']) : null;
if (emptyShared) {
    const emptyRow = monitor.remoteWhy(idleRow({
        covered: emptyShared.covered, haul: emptyShared.haul, active: emptyShared.active,
        minerKnown: emptyShared.known, haulerKnown: emptyShared.known,
    }));
    check(emptyRow.why.indexOf('sourceIdle') >= 0, 'shared remote with no miners flags sourceIdle');
    check(emptyRow.why.indexOf('noHauler') >= 0, 'shared remote with no haulers flags noHauler');
}

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('monitor idle-remote regression harness: all checks passed');
