'use strict';

// Regression: idle reuse must not take a remote builder that is already
// working its assigned room with energy.

const assert = require('assert');
const idle = require('../default/modules/spawning/idleReuse.js');

const body = ['work', 'carry', 'move'];

function candidate(over) {
    return Object.assign({
        name: 'builder1',
        role: 'remoteBuilder',
        body,
        ticksToLive: 1500,
        roomName: 'E41S28',
        recycling: false,
        idleUntil: 1000,
        idleSince: 0,
        threat: false,
        colony: 'E41S27',
        destination: 'E41S28',
        assignment: '',
        operation: '',
        military: false,
        spawning: false,
        stationary: false,
        needsRenewal: false,
        trailer: false,
        squad: false,
        lowPower: false,
        workActive: false,
        now: 1000,
    }, over);
}

const request = {
    role: 'remoteBuilder',
    body,
    destination: 'E41S30',
    colony: 'E41S27',
    jobRoom: 'E41S30',
    assignment: '',
    operation: '',
    military: false,
    squad: false,
    now: 1000,
};

function testWorkingBuilderNotReused() {
    const working = candidate({workActive: true});
    assert.strictEqual(idle.pickIdleCreep([working], request), null,
        'a builder working its room with energy must not be reassigned');
}

function testIdleBuilderStillReused() {
    const idleBuilder = candidate({workActive: false});
    assert.strictEqual(idle.pickIdleCreep([idleBuilder], request), idleBuilder,
        'an idle builder with no active work remains a valid donor');
}

testWorkingBuilderNotReused();
testIdleBuilderStillReused();
console.log('remote-builder-reuse-harness: ok');
