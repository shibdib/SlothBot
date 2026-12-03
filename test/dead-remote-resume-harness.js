/*
 * Dead remote resume harness.
 * A paper claim the colony is not staffing must be suspended (reason + expiry),
 * resumed when it clears the energy-per-CPU bar, or released.
 * Run: node test/dead-remote-resume-harness.js (exit 0 = pass)
 */
'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

// Top-level requires of remoteMining.js. Everything else is lazy and try-wrapped.
const stubs = {
    pathRoute: {
        getRoute: () => undefined,
        nativeFindRoute: () => [],
    },
    spawnFlow: {
        ENERGY_ACCRUAL_FLOOR: 0,
        usableEnergyState: () => 0,
    },
    skThreat: {
        skRoomThreat: () => ({guardOnSite: false}),
        civilianSkSpook: () => null,
    },
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) {
    return Object.prototype.hasOwnProperty.call(stubs, req) ? req : origResolve.call(this, req, ...a);
};
const origLoad = Module._load;
Module._load = function (req, ...a) {
    return Object.prototype.hasOwnProperty.call(stubs, req) ? stubs[req] : origLoad.call(this, req, ...a);
};

global.RESOURCE_ENERGY = 'energy';
global.MY_USERNAME = 'me';
global.FRIENDLIES = [];
global.MY_ROOMS = [];
global.CREEP_QUEUES = {};
global.Game = {
    time: 1000,
    rooms: {},
    creeps: {},
    cpu: {getUsed: () => 0, bucket: 10000, tickLimit: 500},
    map: {
        getRoomLinearDistance: () => 1,
        describeExits: () => ({}),
        findExit: () => 0,
    },
};

const remoteMining = require(path.join(__dirname, '../default/modules/spawning/remoteMining.js'));

const COLONY = 'W1N1';
const REMOTE = 'W2N1';
const SOURCE = 'src1';

let failed = 0;

function check(name, fn) {
    try {
        fn();
        console.log('ok ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + e.message);
    }
}

/** Fresh world: one paper claim on REMOTE for COLONY, no suspension. */
function resetState() {
    global.INTEL = {};
    global.INTEL[REMOTE] = {name: REMOTE, sources: 1};
    global.ROOM_REMOTE_TARGETS = {};
    global.ROOM_REMOTE_TARGETS[COLONY] = [{room: REMOTE, source: SOURCE, score: 20}];
    global.Game.time = 1000;
}

function targetCount() {
    return (ROOM_REMOTE_TARGETS[COLONY] || []).length;
}

const SUSPEND_UNTIL = 1500;

check('suspended remote holds while its condition is live and never runs the bar', () => {
    resetState();
    let calls = 0;
    const d = remoteMining.claimDisposition({
        now: 1000,
        conditionLive: true,
        suspension: {reason: 'invader', until: SUSPEND_UNTIL},
        clearsBar: () => {
            calls++;
            return true;
        },
    });
    assert.strictEqual(d.action, 'suspended');
    assert.strictEqual(d.reason, 'invader');
    assert.strictEqual(d.until, SUSPEND_UNTIL);
    assert.strictEqual(calls, 0);
});

check('suspended remote resumes when its condition clears and it still clears the bar', () => {
    resetState();
    remoteMining.suspendRemoteClaim(REMOTE, 'invader', SUSPEND_UNTIL);
    assert.strictEqual(INTEL[REMOTE].suspended.reason, 'invader');
    const d = remoteMining.claimDisposition({
        now: 1100,
        conditionLive: false,
        suspension: INTEL[REMOTE].suspended,
        clearsBar: () => true,
    });
    assert.strictEqual(d.action, 'resume');
    assert.strictEqual(remoteMining.applyClaimDisposition(COLONY, REMOTE, d), true);
    assert.strictEqual(INTEL[REMOTE].suspended, undefined);
    assert.strictEqual(targetCount(), 1, 'claim must stay after resume');
});

check('expired suspension with a clear condition re-runs the bar and resumes', () => {
    resetState();
    remoteMining.suspendRemoteClaim(REMOTE, 'invader', SUSPEND_UNTIL);
    const d = remoteMining.claimDisposition({
        now: SUSPEND_UNTIL + 100,
        conditionLive: false,
        suspension: INTEL[REMOTE].suspended,
        clearsBar: () => true,
    });
    assert.strictEqual(d.action, 'resume');
});

check('condition clear but remote fails the bar is released', () => {
    resetState();
    remoteMining.suspendRemoteClaim(REMOTE, 'invader', SUSPEND_UNTIL);
    const d = remoteMining.claimDisposition({
        now: 1100,
        conditionLive: false,
        suspension: INTEL[REMOTE].suspended,
        clearsBar: () => false,
    });
    assert.strictEqual(d.action, 'release');
    assert.strictEqual(d.reason, 'below-bar');
    remoteMining.applyClaimDisposition(COLONY, REMOTE, d);
    assert.strictEqual(targetCount(), 0, 'released claim must leave ROOM_REMOTE_TARGETS');
    assert.strictEqual(INTEL[REMOTE].suspended, undefined);
});

check('unstaffable claim is released even if it clears the bar and is not suspended', () => {
    resetState();
    let calls = 0;
    const d = remoteMining.claimDisposition({
        now: 1000,
        unstaffable: true,
        conditionLive: false,
        clearsBar: () => {
            calls++;
            return true;
        },
    });
    assert.strictEqual(d.action, 'release');
    assert.strictEqual(d.reason, 'unstaffable');
    assert.strictEqual(calls, 0);
    remoteMining.applyClaimDisposition(COLONY, REMOTE, d);
    assert.strictEqual(targetCount(), 0);
});

check('expired suspension with condition still live re-arms a new expiry', () => {
    resetState();
    const d = remoteMining.claimDisposition({
        now: SUSPEND_UNTIL + 100,
        conditionLive: true,
        suspension: {reason: 'invader', until: SUSPEND_UNTIL},
        clearsBar: () => true,
    });
    assert.strictEqual(d.action, 'suspended');
    assert.strictEqual(d.until, SUSPEND_UNTIL + 100 + remoteMining.SUSPEND_DEFAULT_TICKS);
});

check('applyClaimDisposition rejects an unknown action', () => {
    resetState();
    assert.strictEqual(remoteMining.applyClaimDisposition(COLONY, REMOTE, {action: 'bogus'}), false);
    assert.strictEqual(targetCount(), 1);
});

if (failed) {
    console.log(failed + ' FAILED');
    process.exit(1);
}
console.log('all passed');
process.exit(0);
