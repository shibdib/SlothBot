'use strict';

const assert = require('assert');
const path = require('path');
const mon = require(path.join(__dirname, '../default/modules/module.monitor.js'));

function remote(extra) {
    return Object.assign({
        h: 0, sk: false, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
        active: 0, minerKnown: true, samples: 0, net: 0,
    }, extra || {});
}

// An idle, unparked remote with no harvester or hauler is still flagged.
{
    const w = mon.remoteWhy(remote());
    assert.ok(w.why.indexOf('noHauler') >= 0, 'idle remote should flag noHauler');
    assert.ok(w.why.indexOf('sourceIdle') >= 0, 'idle remote should flag sourceIdle');
}

// A parked remote (skip reason on the row) does not raise noHauler or sourceIdle.
{
    const w = mon.remoteWhy(remote({skip: 'budget'}));
    assert.strictEqual(w.why.indexOf('noHauler'), -1, 'parked remote raised noHauler');
    assert.strictEqual(w.why.indexOf('sourceIdle'), -1, 'parked remote raised sourceIdle');
}

// A parked flag on the row also suppresses those flags.
{
    const w = mon.remoteWhy(remote({parked: true}));
    assert.strictEqual(w.why.indexOf('noHauler'), -1);
    assert.strictEqual(w.why.indexOf('sourceIdle'), -1);
}

// Hostiles and negative net still flag on a parked remote.
{
    const w = mon.remoteWhy(remote({parked: true, h: 2, samples: 5, net: -20}));
    assert.ok(w.why.indexOf('hostile') >= 0, 'parked remote dropped hostile');
    assert.ok(w.why.indexOf('negativeNet') >= 0, 'parked remote dropped negativeNet');
}

// remoteParked reads the budget memory for parked flags and skip reasons.
{
    global.Memory = {_remoteBudget: {parked: {E43S25: true}}};
    assert.strictEqual(mon.remoteParked('E43S25'), true, 'parked map not honored');
    global.Memory = {_remoteBudget: {skip: {E49S22: 'budget'}}};
    assert.strictEqual(mon.remoteParked('E49S22'), true, 'skip map not honored');
    global.Memory = {};
    assert.strictEqual(mon.remoteParked('E36S14'), false, 'idle remote wrongly parked');
    delete global.Memory;
}

// A shared remote counts each source and each staff creep once across colonies,
// even when a colony or a source is listed more than once.
{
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
    const shared = mon.mergeStaff(scan, ['A', 'B', 'A'], 'R', ['s1', 's1', 's2']);
    assert.strictEqual(shared.known, true, 'shared remote staff unknown');
    assert.strictEqual(shared.active, 1, 'miner counted more than once');
    assert.strictEqual(shared.covered, 1, 'covered sources miscounted');
    assert.strictEqual(shared.haul, 1, 'hauler counted more than once');
}

console.log('monitor idle-remote regression: PASS');
