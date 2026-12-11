'use strict';

/*
 * CPU-drop holds: full-bucket pressure is off, holds expire, budget does not
 * admit a dropped or foreign-reserved room, and an adjacent remote is staffed
 * only by pickColonyForAdjacentRemote.
 * Run: node test/cpu-drop-hold-harness.js
 */

const path = require('path');
const fs = require('fs');
const Module = require('module');

const MOD = path.join(__dirname, '..', 'default', 'modules');
const rc = require(path.join(MOD, 'remoteCpu.js'));
const rb = require(path.join(MOD, 'remoteBudget.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function samplesAround(n, lo, hi) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(lo + (i % ((hi - lo) / 10 + 1)) * 10);
    return out;
}

function testCpuUnderPressure() {
    assert(rc.cpuUnderPressure(267, 292, 10000) === false,
        'cpuUnderPressure(267, 292, 10000) is false');
    assert(rc.cpuUnderPressure(267, 292, 4000) === true,
        'cpuUnderPressure(267, 292, 4000) is true');
}

function testSpikeRegression() {
    const samples = samplesAround(30, 190, 270);
    samples.push(460, 460);
    global.Game = {time: 10000, cpu: {limit: 292, bucket: 10000}};
    assert(rc.pressureNow({samples: samples}) === false,
        '30 samples of 190-270 plus two 460 spikes with a full bucket do not set pressure');
    assert(rc.typicalCpu(samples, 292) < 292 * rc.PRESSURE_RATIO,
        'typical CPU drops the 460 spikes and stays under 90% of the limit');
}

function testRefreshHoldsFullBucket() {
    global.Game = {time: 10000, cpu: {limit: 292, bucket: 10000}};
    global.Memory = {_cpuDrop: {
        E35S11: 20000,
        E41S22: {until: 20000, since: 5000},
    }};
    const bag = {samples: Array(30).fill(267), calmSince: 0};
    rc.refreshHolds(bag);
    assert(!global.Memory._cpuDrop.E35S11 && !global.Memory._cpuDrop.E41S22
        && Object.keys(global.Memory._cpuDrop).length === 0,
        'refreshHolds with a full bucket and a mean of 267 clears _cpuDrop');
}

function testRefreshHoldsAgeCap() {
    global.Game = {time: 10000, cpu: {limit: 292, bucket: 4000}};
    const since = 10000 - 1000;
    const nearCapSince = 10000 - (rc.MAX_HOLD_AGE - 100);
    global.Memory = {_cpuDrop: {
        FRESH: {until: 10200, since: since},
        OLD: {until: 20000, since: 10000 - rc.MAX_HOLD_AGE - 1},
        LEGACY: 20000,
        CAPPED: {until: 20000, since: nearCapSince},
    }};
    rc.refreshHolds({samples: Array(30).fill(267), calmSince: 0});
    const fresh = global.Memory._cpuDrop.FRESH;
    assert(fresh && fresh.until === 10000 + rc.CALM_TICKS && fresh.since === since,
        'with bucket < 5000 a hold extends');
    assert(!global.Memory._cpuDrop.OLD, 'a hold past the age cap is dropped');
    assert(!global.Memory._cpuDrop.LEGACY, 'a legacy number with no set time is dropped');
    const capped = global.Memory._cpuDrop.CAPPED;
    const capUntil = nearCapSince + rc.MAX_HOLD_AGE;
    assert(capped && capped.until === capUntil && capped.until < 10000 + rc.CALM_TICKS,
        'a hold extends, but not past the age cap');
}

function testShouldSkipAfterExpire() {
    global.Game = {time: 10000, cpu: {limit: 292, bucket: 10000}, rooms: {}};
    global.Memory = {_cpuDrop: {W1N2: {until: 10000, since: 7000}}};
    assert(rc.cpuDropActive('W1N2') === false, 'shouldSkipRemote is false after the hold expires');
    global.Game.time = 9999;
    assert(rc.cpuDropActive('W1N2') === true, 'shouldSkipRemote is true while the hold is live');

    const spawnSrc = fs.readFileSync(path.join(MOD, 'spawning', 'spawnRemote.js'), 'utf8');
    const skipFn = spawnSrc.slice(spawnSrc.indexOf('function shouldSkipRemoteUncached'),
        spawnSrc.indexOf('function coreClearTargetIsOurs'));
    assert(skipFn.indexOf('cpuDrop.until || cpuDrop') !== -1,
        'shouldSkipRemote reads until from a {until, since} hold');
    assert(skipFn.indexOf('> Game.time') !== -1,
        'shouldSkipRemote is false once until is no longer after Game.time');
}

function testAdmitNetHeld() {
    global.Game = {time: 1000, cpu: {bucket: 10000, limit: 20}, creeps: {}};
    global.Memory = {_cpuDrop: {E35S11: {until: 2000, since: 500}}};
    assert(rb.cpuDropHeld('E35S11') === true, 'cpuDropHeld is true for a live hold');
    assert(rb.netHeld('E35S11') === true, 'netHeld is true for a room in _cpuDrop with no net-park');
    assert(rb.admit('E35S11') === false, 'admit is false for a room in _cpuDrop');
    global.Game.time = 2000;
    assert(rb.cpuDropHeld('E35S11') === false, 'cpuDropHeld is false after the hold expires');
    assert(rb.netHeld('E35S11') === false, 'netHeld is false after the hold expires with no net-park');
}

function testSelectRowsExcludes() {
    global.Game = {time: 1000, cpu: {bucket: 10000, limit: 20}};
    global.Memory = {_cpuDrop: {HELD: {until: 5000, since: 100}}};
    const picked = rb.selectRows([
        {room: 'OK', cpu: 1, energyPerCpu: 5, measured: true},
        {room: 'HELD', cpu: 1, energyPerCpu: 8, measured: true},
        {room: 'FRN', cpu: 1, energyPerCpu: 9, measured: true, veto: true, vetoReason: 'safety'},
    ], 20, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(picked.rooms.indexOf('OK') !== -1, 'selectRows keeps a free room');
    assert(picked.rooms.indexOf('HELD') === -1, 'selectRows excludes a _cpuDrop room');
    assert(picked.rooms.indexOf('FRN') === -1, 'selectRows excludes a foreign-reserved room');
    assert(picked.skip.HELD === 'cpu', 'a held room is skipped as cpu');
    assert(picked.skip.FRN === 'safety', 'a foreign-reserved room is skipped as safety');
}

(function collectRowsWorld() {
    const origLoad = Module._load;
    const picks = Object.create(null);
    const foreign = Object.create(null);
    const fakeMining = {
        isExitNeighbor(home, room) {
            return (home === 'E42S24' && room === 'E43S24')
                || (home === 'E43S23' && room === 'E43S24')
                || (home === 'E43S9' && (room === 'E43S8' || room === 'E44S9'))
                || (home === 'E1S1' && (room === 'E32S16' || room === 'OK1' || room === 'HELD1'));
        },
        isKeeperYieldRoom() { return false; },
        pickColonyForAdjacentRemote(room) {
            if (room in picks) return picks[room];
            return 'E1S1';
        },
        foreignReservationTicks(room) { return foreign[room] || 0; },
        dropRemoteFromColony() {},
    };
    Module._load = function (request) {
        if (request === 'remoteCpu') return rc;
        if (request === 'remoteMining') return fakeMining;
        return origLoad.apply(this, arguments);
    };

    function world(homes, targets, time) {
        global.MY_ROOMS = homes;
        global.MY_USERNAME = 'Bob';
        global.ROOM_REMOTE_TARGETS = targets;
        global.Memory = {};
        global.INTEL = {};
        const rooms = {};
        for (let i = 0; i < homes.length; i++) rooms[homes[i]] = {name: homes[i]};
        global.Game = {
            time: time || 20000,
            cpu: {bucket: 10000, limit: 20},
            rooms: rooms,
            creeps: {},
            map: {describeExits() { return {}; }},
        };
    }

    function testCollectForeignAndHeld() {
        world(['E1S1'], {E1S1: [{room: 'OK1'}, {room: 'HELD1'}, {room: 'E32S16'}]});
        picks.OK1 = 'E1S1';
        picks.HELD1 = 'E1S1';
        picks.E32S16 = 'E1S1';
        foreign.E32S16 = 400;
        global.Memory._cpuDrop = {HELD1: {until: 30000, since: 19000}};
        const rows = rb.collectRows(null);
        const byRoom = Object.create(null);
        for (let i = 0; i < rows.length; i++) byRoom[rows[i].room] = rows[i];
        assert(byRoom.OK1 && !byRoom.OK1.veto, 'collectRows keeps a free adjacent room');
        assert(byRoom.HELD1 && byRoom.HELD1.veto === true, 'collectRows vetoes a _cpuDrop room');
        assert(byRoom.E32S16 && byRoom.E32S16.veto === true,
            'collectRows vetoes a foreign-reserved room');
        const sel = rb.selectRows(rows, 20, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
        assert(sel.rooms.indexOf('OK1') !== -1, 'selectRows keeps the free room from collectRows');
        assert(sel.rooms.indexOf('HELD1') === -1, 'selectRows excludes the held collectRows room');
        assert(sel.rooms.indexOf('E32S16') === -1, 'selectRows excludes the foreign-reserved room');
    }

    function testAdjacentPicker() {
        world(['E42S24', 'E43S23'], {
            E42S24: [{room: 'E43S24'}],
            E43S23: [{room: 'E43S24'}],
        });
        picks.E43S24 = 'E43S23';
        const rows = rb.collectRows(null);
        assert(rows.length === 1 && rows[0].room === 'E43S24' && rows[0].colony === 'E43S23',
            'an adjacent room is staffed only by the colony the picker returns');
    }

    function testPickerNullSkips() {
        world(['E43S9'], {E43S9: [{room: 'E43S8'}, {room: 'E44S9'}]});
        picks.E43S8 = null;
        picks.E44S9 = null;
        const rows = rb.collectRows(null);
        const names = rows.map(function (r) { return r.room; });
        assert(names.indexOf('E43S8') === -1 && names.indexOf('E44S9') === -1,
            'an adjacent room the picker rejects is not staffed');
    }

    try {
        testCollectForeignAndHeld();
        testAdjacentPicker();
        testPickerNullSkips();
    } finally {
        Module._load = origLoad;
        for (const k in picks) delete picks[k];
        for (const k in foreign) delete foreign[k];
    }
})();

testCpuUnderPressure();
testSpikeRegression();
testRefreshHoldsFullBucket();
testRefreshHoldsAgeCap();
testShouldSkipAfterExpire();
testAdmitNetHeld();
testSelectRowsExcludes();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('cpu-drop-hold harness ok');
