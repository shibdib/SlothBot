'use strict';

/*
 * SK-2 keeper remote lifecycle: candidate -> staffing -> measured -> kept | parked.
 * A guard is never paid for without miners; a keeper room gets one fair full trial.
 * Run: node test/sk-lifecycle-harness.js
 */

const path = require('path');
const fs = require('fs');
const Module = require('module');

const MOD = path.join(__dirname, '..', 'default', 'modules');
const rb = require(path.join(MOD, 'remoteBudget.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const MIN = rb.MIN_SAMPLE;
let remoteImpl = null;
const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'remoteBudget') return rb;
    // Same module the harness already loaded by path, so dropUnchosen's
    // require('remoteMining') hits this even without the gate resolver.
    if (request === 'remoteMining' && remoteImpl) return remoteImpl;
    if (request === 'pathRoute') return {getRoute() { return null; }, nativeFindRoute() { return []; }};
    if (request === 'spawnFlow') return {ENERGY_ACCRUAL_FLOOR: 4, usableEnergyState() { return 2; }};
    if (request === 'skThreat') return origLoad.apply(this, [path.join(MOD, 'skThreat.js')]);
    if (request === 'remoteCpu') return {
        ENERGY_PER_CPU_FLOOR: 1.5, ENERGY_PER_CPU_RESTORE: 2.0,
        windowStats() { return null; },
        resetWindow() {},
        underPressure() { return false; },
    };
    return origLoad.apply(this, arguments);
};

const remote = require(path.join(MOD, 'spawning', 'remoteMining.js'));
remoteImpl = remote;

function world(opts) {
    const o = opts || {};
    global.MY_ROOMS = ['E1S1'];
    global.ROOM_REMOTE_TARGETS = o.targets || {E1S1: [{room: 'E2S1', source: 'src1', score: 40}]};
    global.Memory = o.memory || {};
    global.Game = {
        time: o.time || 20000,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {E1S1: {name: 'E1S1', level: 8, energyCapacityAvailable: 12900, storage: {my: true}, memory: {}}},
        creeps: o.creeps || {},
        map: {
            describeExits(name) {
                if (name === 'E1S1') return {1: 'E2S1', 3: 'E3S1'};
                return null;
            },
            getRoomLinearDistance() { return 1; },
        },
    };
    global.INTEL = {
        E2S1: {name: 'E2S1', sk: true, sources: 3},
        E3S1: {name: 'E3S1', sk: true, sources: 3},
    };
    global.CREEP_QUEUES = o.queues || {};
    global.SK_MINING = true;
    global.SK_MINING_LEVEL = 7;
}

const prev = {
    Game: global.Game, Memory: global.Memory, MY: global.MY_ROOMS,
    TG: global.ROOM_REMOTE_TARGETS, INTEL: global.INTEL, CQ: global.CREEP_QUEUES,
};

try {
    assert(rb.skWindowReady(300, 1500, 1500) === false,
        '(3) a 1500-tick window with first harvest at t+300 is not ready at t+1500');
    assert(rb.skWindowReady(300, 1800, 1500) === true,
        '(3) that window is ready at t+1800, judged on [t+300, ...] only');
    assert(rb.skWindowReady(0, 2000, 1500) === false,
        '(3) no first harvest means the window is not ready');

    const judged = rb.applyNetDecision(null, {
        net: -4, measured: true, epc: 0.2, keeper: true, unstaffed: true,
        firstHarvestTick: 300, staffing: false,
    }, 1500);
    const staffing = rb.applyNetDecision(null, {
        net: -4, measured: true, epc: 0.2, keeper: true, unstaffed: true,
        staffing: true, staffingSince: 0, staffTimeout: 600,
        windowTicks: 1500, delivered: 0, firstHarvestTick: 300,
    }, 1500);
    assert(judged.veto === true, '(3) a measured keeper sample still parks');
    assert(staffing.veto === false || staffing.parkReason === 'staff',
        '(3) staffing with firstHarvest set is not this path; without it the ramp is not floor-judged');

    world({time: 1000});
    const winEarly = rb.skWindowReady(250, 1000, 1500);
    const winLate = rb.skWindowReady(250, 1000 + 250 + MIN, 1500);
    assert(winEarly === false, '(3) guard arrival at t+250 does not start the window');
    assert(winLate === true, '(3) first harvest at t+300 plus MIN_SAMPLE is a full measured window');

    // (1) parked SK room queues no SKAttacker.
    world({
        time: 1000,
        memory: {_netPark: {E2S1: {probe: 5000, reset: 0, floor: 1, reason: 'floor'}}},
    });
    assert(rb.netHeld('E2S1') === true, '(1) a floor-parked keeper is net-held');
    assert(rb.netHeldBlocksRole('SKAttacker', 'E2S1') === true,
        '(1) parked SK room queues no SKAttacker');
    assert(rb.admit('E2S1') === false, '(1) admit is false while held');
    assert(remote.skDestinationAdmitted('E2S1', 'E1S1') === false,
        '(1) the parked room is not admitted');

    // (2) admitted SK room with source paper is the staffing set: guard + harvesters + haulers.
    world({time: 20000});
    assert(rb.netHeld('E2S1') === false, '(2) an unparked keeper is not held');
    assert(rb.admit('E2S1') === true, '(2) with no closed budget the room is admitted');
    const paper = (global.ROOM_REMOTE_TARGETS.E1S1 || []).filter(function (t) {
        return t.room === 'E2S1' && t.source;
    });
    assert(paper.length === 1, '(2) admitted SK room has civilian source paper');
    rb.beginStaffing('E2S1', 20000);
    const life = rb.skLifeOf('E2S1');
    assert(life && life.state === 'staffing' && life.staffingSince === 20000,
        '(2) beginStaffing records staffingSince');
    const spawnSrc = fs.readFileSync(path.join(MOD, 'spawning', 'spawnRemote.js'), 'utf8');
    const staffAt = spawnSrc.indexOf('function staffSkRoom');
    const staffFn = staffAt >= 0 ? spawnSrc.slice(staffAt, staffAt + 1800) : '';
    assert(staffAt >= 0, '(2) staffSkRoom exists');
    assert(staffFn.indexOf("'SKAttacker'") !== -1 || staffFn.indexOf('handleSkCreeps') !== -1,
        '(2) staffing queues the guard first');
    assert(staffFn.indexOf('remoteHarvester') !== -1, '(2) admitted SK room queues harvesters in the staffing pass');
    assert(staffFn.indexOf("role: 'remoteHauler'") === -1,
        '(2) haulers wait for handleRemoteHaulers once a harvester covers the source');
    const resAt = spawnSrc.indexOf('function handleReservation');
    const resFn = resAt >= 0 ? spawnSrc.slice(resAt, resAt + 1400) : '';
    assert(resFn.indexOf("getCreepCount(undefined, 'remoteHarvester', remoteName)") !== -1,
        '(2) a reserver waits for a live harvester');
    assert(resFn.indexOf("countQueuedRole(room.name, 'remoteHarvester'") === -1,
        '(2) a queued harvester is not staffing for a reserver');
    assert(spawnSrc.indexOf('guardOnly') === -1 || spawnSrc.indexOf('skShouldQueueGuard') !== -1,
        '(2) guard-only parked restaff is gone; admission gates the attacker');

    // (4) dropUnchosen does not extend an existing floor hold over 5 passes.
    world({
        time: 20000,
        memory: {
            _netPark: {E2S1: {probe: 40000, reset: 0, floor: 1, reason: 'floor'}},
            _remoteBudget: {rooms: [], closed: 0, tick: 20000},
        },
    });
    for (let p = 0; p < 5; p++) {
        global.Game.time = 20000 + p * 100;
        rb.dropUnchosen('E1S1');
    }
    assert(global.Memory._netPark.E2S1.probe === 40000,
        '(4) dropUnchosen does not extend an existing floor hold over 5 passes');

    // (5) parked room's live guard is reassigned, else recycled after current kill.
    world({
        time: 20000,
        targets: {
            E1S1: [
                {room: 'E2S1', source: 's1', score: 40},
                {room: 'E3S1', source: 's2', score: 40},
            ],
        },
        memory: {_netPark: {E2S1: {probe: 50000, reset: 0, floor: 1}}},
    });
    const parkedGuard = {
        name: 'ska8301',
        room: {name: 'E2S1'},
        memory: {role: 'SKAttacker', destination: 'E2S1', colony: 'E1S1', arrived: true, skDoneTask: true},
    };
    const reassign = remote.skGuardAdmissionAction(parkedGuard);
    assert(reassign.action === 'reassign' && reassign.dest === 'E3S1',
        '(5) a parked room\'s live guard is reassigned to an unguarded admitted SK room');

    const fighting = {
        name: 'ska8398',
        room: {name: 'E2S1'},
        memory: {role: 'SKAttacker', destination: 'E2S1', colony: 'E1S1', keeper: 'k1', arrived: true},
    };
    global.ROOM_REMOTE_TARGETS = {E1S1: [{room: 'E2S1', source: 's1', score: 40}]};
    const finish = remote.skGuardAdmissionAction(fighting);
    assert(finish.action === 'finish',
        '(5) with no other admitted SK room the guard finishes its current kill');

    const doneAtHome = {
        name: 'ska8301',
        room: {name: 'E1S1'},
        memory: {role: 'SKAttacker', destination: 'E2S1', colony: 'E1S1', arrived: true, skDoneTask: true},
    };
    const rec = remote.skGuardAdmissionAction(doneAtHome);
    assert(rec.action === 'recycle', '(5) after the kill the guard recycles at home');

    // (6) staffing timeout parks with reason staff.
    const staffPark = rb.applyNetDecision(null, {
        staffing: true, keeper: true, staffingSince: 100, staffTimeout: 600,
        net: 2, measured: false, windowTicks: 50, delivered: 0,
    }, 800);
    assert(staffPark.veto === true && staffPark.parkReason === 'staff',
        '(6) staffing timeout parks with reason staff');
    assert(staffPark.hold && staffPark.hold.reason === 'staff' && !staffPark.hold.floor,
        '(6) a staff park is not a floor hold');
    world({time: 800});
    rb.markSkParked('E2S1', 'staff');
    writeHoldViaBudget('E2S1', staffPark.hold);
    const pub = rb.skLifePublish('E2S1');
    assert(pub.state === 'parked' && pub.parkReason === 'staff',
        '(6) seg30/33 publish state and park reason');

    const idleFull = rb.applyNetDecision(null, {
        staffing: true, keeper: true, staffingSince: 100, staffTimeout: 2000,
        windowTicks: MIN, delivered: 0, windowNet: -4, net: 12,
    }, 200);
    assert(idleFull.veto === true && idleFull.parkReason === 'staff',
        '(6) a full empty negative window without first harvest is a staff park');

    // (7) SK-2b: unknown / unadmitted queues no SKAttacker; a spawned guard
    // is reassigned or recycled only after its first useful task, never
    // immediately at home.
    world({time: 26, targets: {E1S1: [{room: 'E2S1', score: 32}]}});
    const noSource = (global.ROOM_REMOTE_TARGETS.E1S1 || []).filter(function (t) {
        return t.room === 'E2S1' && t.source;
    });
    assert(noSource.length === 0, '(7) unknown-source paper has no civilian assignment');
    global.Memory._remoteBudget = {rooms: [], closed: 1, tick: 26};
    assert(rb.admit('E2S1') === false, '(7) a keeper whose score did not enter the set is unadmitted');
    assert(remote.skDestinationAdmitted('E2S1', 'E1S1') === false,
        '(7) unknown-and-unadmitted queues no SKAttacker');

    const freshAtHome = {
        name: 'ska8325',
        room: {name: 'E1S1'},
        memory: {role: 'SKAttacker', destination: 'E2S1', colony: 'E1S1'},
        ticksToLive: 1457,
    };
    const atHome = remote.skGuardAdmissionAction(freshAtHome);
    assert(atHome.action === 'task',
        '(7) a guard already spawned is not recycled immediately at home');
    assert(atHome.action !== 'recycle', '(7) first useful task comes before recycle');

    rb.noteSkHarvest('E2S1', 300);
    const harvested = rb.skLifeOf('E2S1');
    assert(harvested && harvested.firstHarvestTick === 300 && harvested.windowStart === 300,
        'noteSkHarvest stamps firstHarvestTick and windowStart');
    assert(harvested.state === 'measured', 'first harvest moves the room to measured');
    assert(rb.noteSkHarvest('E2S1', 400) === 300, 'a later harvest does not move the window start');

    const bits = rb.skLifePublish('E2S1');
    assert(bits.state === 'measured' && bits.firstHarvestTick === 300,
        'seg30/33 publish firstHarvestTick');
} finally {
    Module._load = origLoad;
    if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
    if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
    if (prev.MY === undefined) delete global.MY_ROOMS; else global.MY_ROOMS = prev.MY;
    if (prev.TG === undefined) delete global.ROOM_REMOTE_TARGETS; else global.ROOM_REMOTE_TARGETS = prev.TG;
    if (prev.INTEL === undefined) delete global.INTEL; else global.INTEL = prev.INTEL;
    if (prev.CQ === undefined) delete global.CREEP_QUEUES; else global.CREEP_QUEUES = prev.CQ;
}

function writeHoldViaBudget(name, hold) {
    global.Memory._netPark = global.Memory._netPark || {};
    global.Memory._netPark[name] = {
        probe: hold.probe, reset: hold.reset ? 1 : 0,
        floor: hold.floor ? 1 : 0, reason: hold.reason,
    };
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('sk lifecycle harness ok');
