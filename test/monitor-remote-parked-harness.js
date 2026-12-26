'use strict';

// Regression harness for module.monitor.js remote health.
// Parked remotes must not raise noHauler or sourceIdle, hostile and negativeNet
// must still raise, shared remotes must merge sources and staff across colonies,
// and an unparked idle remote must still be flagged.

const path = require('path');

const monitor = require(path.join(__dirname, '..', 'default', 'modules', 'module.monitor.js'));

let failed = 0;

function check(name, cond, detail) {
    if (!cond) {
        failed++;
        console.log('FAIL', name, detail !== undefined ? JSON.stringify(detail) : '');
    }
}

function setGlobals(opts) {
    global.Game = {time: 1000, rooms: {}, creeps: opts.creeps || {}};
    global.MY_ROOMS = ['E42S26', 'E42S27'];
    global.ROOM_REMOTE_TARGETS = opts.targets;
    global.INTEL = {};
    global.Memory = {_remoteBudget: opts.budget || {parked: {}, skip: {}}};
    global.MY_USERNAME = 'me';
}

function flags(row) {
    return monitor.remoteWhy(row).why;
}

function testParkedRemoteRaisesNoStaffFlags() {
    setGlobals({
        targets: {E42S26: [{room: 'E43S26', source: 's1'}, {room: 'E43S26', source: 's2'}]},
        budget: {parked: {E43S26: true}, skip: {E43S26: 'budget'}},
    });
    const remotes = monitor.gatherRemotes();
    const row = remotes.filter(r => r.name === 'E43S26')[0];
    check('parked remote gathered', !!row);
    if (!row) return;
    check('parked flag reaches row', row.parked === true, row);
    const why = flags(row);
    check('parked remote no noHauler', why.indexOf('noHauler') === -1, why);
    check('parked remote no sourceIdle', why.indexOf('sourceIdle') === -1, why);
}

function testParkedRemoteKeepsHostileAndNegativeNet() {
    const why = monitor.remoteWhy({
        h: 2, sk: false, parked: true, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 5, net: -20,
    }).why;
    check('parked keeps hostile', why.indexOf('hostile') >= 0, why);
    check('parked keeps negativeNet', why.indexOf('negativeNet') >= 0, why);
}

function testParkedSkRemoteNotLeftFlagged() {
    const why = monitor.remoteWhy({
        h: 0, sk: true, skip: 'budget', res: 0, haulerKnown: true, total: 3, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 1, net: 0,
    }).why;
    check('parked SK no noHauler', why.indexOf('noHauler') === -1, why);
    check('parked SK no sourceIdle', why.indexOf('sourceIdle') === -1, why);
    check('parked SK no unreserved', why.indexOf('unreserved') === -1, why);
}

function testUnparkedIdleRemoteStillFlagged() {
    const why = monitor.remoteWhy({
        h: 0, sk: false, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    }).why;
    check('idle unparked noHauler', why.indexOf('noHauler') >= 0, why);
    check('idle unparked sourceIdle', why.indexOf('sourceIdle') >= 0, why);
}

function testSharedRemoteMergesAcrossColonies() {
    setGlobals({
        targets: {
            E42S26: [{room: 'R', source: 's1'}],
            E42S27: [{room: 'R', source: 's1'}, {room: 'R', source: 's2'}],
        },
        creeps: {
            m1: {name: 'm1', room: {name: 'R'}, memory: {role: 'remoteHarvester', colony: 'E42S26', destination: 'R', other: {source: 's1'}}},
            h1: {name: 'h1', room: {name: 'R'}, memory: {role: 'remoteHauler', colony: 'E42S27', other: {remoteRoom: 'R', source: 's1'}}},
        },
    });
    const merged = monitor.mergeStaff(null, ['E42S26', 'E42S27'], 'R', ['s1', 's2']);
    check('shared known', merged.known === true, merged);
    check('shared active counts sources once', merged.active === 1, merged);
    check('shared covered counts sources once', merged.covered === 1, merged);
    check('shared haul counts hauler once', merged.haul === 1, merged);
    const remotes = monitor.gatherRemotes();
    const row = remotes.filter(r => r.name === 'R')[0];
    check('shared remote gathered', !!row);
    if (row) check('shared total dedupes sources', row.total === 2, row);
}

testParkedRemoteRaisesNoStaffFlags();
testParkedRemoteKeepsHostileAndNegativeNet();
testParkedSkRemoteNotLeftFlagged();
testUnparkedIdleRemoteStillFlagged();
testSharedRemoteMergesAcrossColonies();

if (failed) {
    console.log('monitor-remote-parked-harness: ' + failed + ' failed');
    process.exitCode = 1;
} else {
    console.log('monitor-remote-parked-harness: all passed');
}
