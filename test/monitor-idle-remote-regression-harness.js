'use strict';
// Regression harness for module.monitor.js remote flags.
// Idle unparked remotes must flag noHauler/sourceIdle. Parked remotes (skip or parked)
// must not. Parked remotes must report p:1 in the segment. Shared remotes count once.
const assert = require('assert');
const path = require('path');

const monitor = require(path.join(__dirname, '../default/modules/module.monitor.js'));

function idleRow(extra) {
    return Object.assign({
        h: 0, sk: false, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    }, extra || {});
}

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log('ok - ' + name);
}

check('idle unparked remote flags noHauler and sourceIdle', function () {
    const st = monitor.remoteWhy(idleRow());
    assert.ok(st.why.indexOf('noHauler') >= 0, 'noHauler expected: ' + JSON.stringify(st));
    assert.ok(st.why.indexOf('sourceIdle') >= 0, 'sourceIdle expected: ' + JSON.stringify(st));
});

check('remote parked by skip reason raises no noHauler or sourceIdle', function () {
    const st = monitor.remoteWhy(idleRow({skip: 'budget'}));
    assert.strictEqual(st.why.indexOf('noHauler'), -1);
    assert.strictEqual(st.why.indexOf('sourceIdle'), -1);
});

check('remote parked by flag raises no noHauler or sourceIdle', function () {
    const st = monitor.remoteWhy(idleRow({parked: true}));
    assert.strictEqual(st.why.indexOf('noHauler'), -1);
    assert.strictEqual(st.why.indexOf('sourceIdle'), -1);
});

check('parked SK remote is not flagged unreserved, noHauler, or sourceIdle', function () {
    const st = monitor.remoteWhy(idleRow({sk: true, res: 0, total: 3, parked: true}));
    assert.strictEqual(st.why.indexOf('unreserved'), -1);
    assert.strictEqual(st.why.indexOf('noHauler'), -1);
    assert.strictEqual(st.why.indexOf('sourceIdle'), -1);
});

check('parked remote keeps hostile and negativeNet flags', function () {
    const st = monitor.remoteWhy(idleRow({parked: true, h: 2, samples: 5, net: -20}));
    assert.ok(st.why.indexOf('hostile') >= 0);
    assert.ok(st.why.indexOf('negativeNet') >= 0);
});

check('parked remote is marked p:1 in the segment summary', function () {
    const summary = monitor.buildSummary({
        time: 1, bucket: 1000, cpuAvg: 1, cpuLimit: 20, errors: 0, rooms: [],
        remotes: [{
            name: 'E43S25', own: 'E42S26', net: -5, res: 0, h: 2, sk: false, parked: true,
            total: 2, active: 0, minerKnown: true, covered: 0, haul: 0, haulerKnown: true, samples: 5,
        }],
    });
    assert.ok(summary.m && summary.m.E43S25, 'parked remote with flags should be listed');
    assert.strictEqual(summary.m.E43S25.p, 1);
});

check('shared remote counts each source once across colonies', function () {
    global.MY_ROOMS = ['A', 'B'];
    global.ROOM_REMOTE_TARGETS = {
        A: [{room: 'R', source: 's1'}],
        B: [{room: 'R', source: 's1'}],
    };
    global.Memory = {};
    global.Game = {time: 1, creeps: {}, rooms: {}};
    const remotes = monitor.gatherRemotes();
    const r = remotes.filter(function (x) { return x.name === 'R'; });
    assert.strictEqual(r.length, 1, 'one entry for the shared remote');
    assert.strictEqual(r[0].total, 1, 'source counted once');
    assert.strictEqual(r[0].own, 'A', 'first owning colony kept');
    delete global.MY_ROOMS;
    delete global.ROOM_REMOTE_TARGETS;
    delete global.Memory;
    delete global.Game;
});

console.log('monitor idle remote regression: ' + passed + ' checks passed');
