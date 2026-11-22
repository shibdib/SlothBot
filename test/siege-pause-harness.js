/*
 * Siege pause kill switch (t473u). Run: node test/siege-pause-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const pause = require(path.join(__dirname, '../default/modules/siegePause.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const logs = [];
global.log = {a: (m) => logs.push(m)};
global.roomLink = (r) => r;

function read(rel) {
    return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

function testSwitch() {
    assert(pause.SIEGE_ENABLED === false, 'SIEGE_ENABLED export is false');
    assert(pause.siegesEnabled() === false, 'sieges are paused by default');
    global.SIEGE_ENABLED = true;
    assert(pause.siegesEnabled() === true, 'global.SIEGE_ENABLED = true re-enables sieges');
    delete global.SIEGE_ENABLED;
    assert(pause.siegesEnabled() === false, 'deleting the global pauses sieges again');
}

function testNotePaused() {
    pause._resetForTest();
    logs.length = 0;
    pause.notePaused('E37S12', 'active roomDenial');
    pause.notePaused('E37S12', 'active roomDenial');
    assert(pause.pausedTotal() === 2, 'total counts every skip');
    const first = logs.filter(m => m.indexOf('SIEGE PAUSED:') !== -1 && m.indexOf('E37S12') !== -1);
    assert(first.length === 1, 'one log line per room and kind');
    pause.notePaused('E38S13', 'active roomDenial');
    assert(logs.length === 2, 'a new room logs once more');
    pause._resetForTest();
    assert(pause.pausedTotal() === 0, '_resetForTest zeros the total');
}

function testWiring() {
    const utils = read('default/modules/highCommand/hcUtils.js');
    assert(utils.indexOf("siegePause').siegesEnabled()") !== -1, 'roomDenialLaunchOk checks the siege pause');

    const targets = read('default/modules/highCommand/hcTargets.js');
    assert(targets.indexOf("operation === 'roomDenial' && !siegePause.siegesEnabled()") !== -1, 'setTarget checks the siege pause');
    assert(targets.indexOf("'roomDenial promotion'") !== -1, 'promoteToRoomDenial checks the siege pause');

    const manage = read('default/modules/highCommand/hcManageMilitary.js');
    assert(manage.indexOf("'active roomDenial'") !== -1, 'manageMilitary stands down active roomDenials');
    assert(manage.indexOf('dropSiegeQueue(k)') !== -1, 'manageMilitary drops queued siege spawns');

    const ops = read('default/modules/highCommand/hcMilitaryOps.js');
    assert(ops.indexOf("'manual roomDenial'") !== -1, 'manual roomDenial ops are skipped');

    const flags = read('default/modules/highCommand/hcFlags.js');
    assert(flags.indexOf("'flag roomDenial'") !== -1, 'roomDenial flags are ignored');

    const src = read('default/modules/siegePause.js');
    assert(src.indexOf('cpu') === -1, 'siegePause.js has no CPU or bucket checks');
}

// Functional: hcTargets with the real siegePause, other deps stubbed.
function testTargetsGate() {
    const vm = require('vm');
    const file = path.join(__dirname, '../default/modules/highCommand/hcTargets.js');
    const stubs = {
        hcUtils: {getPriority: () => 1, scoreOriginDistance: () => 3, siegeOpLevel: () => 1, isSiegeCounted: () => false},
        hcCombatAdapt: {decayLevel: (level, at) => ({level: level, at: at})},
        'module.notifications': {notifySiegeLaunch() {}, notifySiegeEvent() {}},
        bodySiegeBoosts: {SIEGE_REQUIRED_BOOSTS: [], SIEGE_OPTIONAL_BOOSTS: []},
        siegePause: pause,
    };
    global.Game = {time: 50000};
    global.Memory = {};
    global.INTEL = {};
    const mod = {exports: {}};
    vm.runInThisContext('(function (exports, require, module) {\n' + fs.readFileSync(file, 'utf8') + '\n})', {filename: file})(
        mod.exports, (n) => { if (!(n in stubs)) throw new Error('unstubbed ' + n); return stubs[n]; }, mod);
    const targets = mod.exports;
    pause._resetForTest();
    targets.setTarget('E38S13', 'roomDenial', 1);
    assert(!Memory.targetRooms || !Memory.targetRooms.E38S13, 'setTarget does not create a roomDenial while paused');
    Memory.targetRooms = Memory.targetRooms || {};
    Memory.targetRooms.E37S12 = {type: 'scout', tick: 1};
    targets.promoteToRoomDenial('E37S12');
    assert(Memory.targetRooms.E37S12.type === 'scout', 'a scout is not promoted to roomDenial while paused');
    targets.setTarget('E1S1', 'remoteDenial', 1);
    targets.setTarget('E2S2', 'guard', 1);
    assert(Memory.targetRooms.E1S1 && Memory.targetRooms.E1S1.type === 'remoteDenial', 'remoteDenial still launches');
    assert(Memory.targetRooms.E2S2 && Memory.targetRooms.E2S2.type === 'guard', 'guard still launches');
    assert(pause.pausedTotal() === 2, 'two siege skips counted, got ' + pause.pausedTotal());
    global.SIEGE_ENABLED = true;
    targets.setTarget('E38S13', 'roomDenial', 1);
    assert(Memory.targetRooms.E38S13 && Memory.targetRooms.E38S13.type === 'roomDenial', 'roomDenial launches again when re-enabled');
    delete global.SIEGE_ENABLED;
}

testSwitch();
testNotePaused();
testWiring();
testTargetsGate();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege-pause-harness ok');
