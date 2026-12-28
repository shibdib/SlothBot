'use strict';
// Regression: an unheld SK candidate (an exit neighbor nobody staffs yet) must not be
// timed out on the staffing clock and parked. Before the fix a stale staffing stamp
// vetoed it with reason 'staff', so it was never selected, never staffed, and stayed
// parked. A room that is listed in targets still times out and parks.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const file = path.join(__dirname, '..', 'default', 'modules', 'remoteBudget.js');
const code = fs.readFileSync(file, 'utf8');

const mod = {exports: {}};
const stubs = {
    remoteCpu: {
        ENERGY_PER_CPU_FLOOR: 1.5,
        ENERGY_PER_CPU_RESTORE: 2.0,
        windowStats: () => null,
        resetWindow() {},
        underPressure: () => false,
    },
    remoteMining: {
        isKeeperYieldRoom: (n) => n === 'SK1' || n === 'SK2',
        pickColonyForAdjacentRemote: () => 'H',
    },
    remoteEstimate: {
        forRemote: () => ({epc: 6, cpu: 2, net: 12, sources: 1, bEpc: 6, bCpu: 2, bNet: 12}),
        measuredBad: () => false,
        windowMature: () => true,
        cached: () => null,
    },
};
const sandbox = {
    module: mod,
    exports: mod.exports,
    require(name) {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    },
    console: console,
    Game: {time: 5000, rooms: {}, creeps: {}, cpu: {limit: 20, bucket: 10000}},
    Memory: {
        // Both stamps are far older than the staffing timeout.
        _skLife: {
            SK1: {state: 'staffing', staffingSince: 1},
            SK2: {state: 'staffing', staffingSince: 1},
        },
    },
    MY_ROOMS: ['H'],
    ROOM_REMOTE_TARGETS: {H: [{room: 'SK2', source: 's'}]},
    roomExits: (n) => (n === 'H' ? {1: 'SK1'} : {}),
};
vm.runInNewContext(code, sandbox, {filename: file});
const bud = mod.exports;

const saved = bud.refresh();
assert.ok(saved, 'refresh returned a pass');
assert.ok(saved.rooms.indexOf('SK1') >= 0,
    'unheld SK candidate must be selected, got rooms ' + JSON.stringify(saved.rooms)
    + ' skip ' + JSON.stringify(saved.skip));
assert.strictEqual(saved.skip.SK1, undefined, 'unheld SK candidate must not be skipped');
const life1 = sandbox.Memory._skLife && sandbox.Memory._skLife.SK1;
assert.ok(!life1 || life1.state !== 'parked', 'unheld candidate must not be marked parked');
assert.ok(!(sandbox.Memory._netPark && sandbox.Memory._netPark.SK1), 'no hold for a candidate');

// A room that is listed in targets and never reached first harvest still parks.
assert.strictEqual(saved.skip.SK2, 'staff', 'listed room past its staffing timeout parks: ' + JSON.stringify(saved.skip));
assert.ok(saved.rooms.indexOf('SK2') === -1, 'parked listed room is not selected');

console.log('remote-budget-unheld-sk-staffing-harness: ok');
