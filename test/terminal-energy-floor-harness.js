'use strict';
// Regression: a terminal must not send raw energy below its surplus target
// (target + balanceExit). Loads the real termTransfers.js with stubbed deps.

const path = require('path');
const Module = require('module');
const assert = require('assert');

const TARGET = 150000;
const BALANCE_EXIT = 0;
const stubs = {
    termState: {usedTerminals: {}},
    termKeep: {},
    termCache: {getDerivedCommodityAmount: () => 0},
    'module.factoryController': {},
    'module.colonyProfile': {
        getColonyRole: () => 'core',
        isCoreRoom: () => false,
        isLaunchRoom: () => false,
        pickFunnelRoom: () => null,
        isFunnelRoom: () => false,
    },
    spawnFlow: {
        ENERGY_ACCRUAL_FLOOR: 0,
        liquidSpend: (room) => ({raw: room.raw, target: TARGET, grade: 2, donate: false, want: false}),
    },
    'tools.profiler': {registerObject() {}},
    temple: {isTempleRoom: () => false, TEMPLE_ENERGY_TARGET: 20000},
    termNodes: {resolveDest: (from, to) => to, canSend: () => true},
    'module.energyGovernor': {
        balanceExit: () => BALANCE_EXIT,
        feeCapFor: () => 1,
        chooseEnergyCargo: () => 'energy',
        batteryUnpackYield: () => 1,
        cargoScore: () => 0,
        discretionarySpendAllowed: () => true,
    },
    termBudget: {
        canAffordSend: () => true,
        mineralFeeAllowed: () => true,
        recordSendCost: () => {},
    },
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const RESOURCE_ENERGY = 'energy';
const RESOURCE_BATTERY = 'battery';
const RESOURCE_OPS = 'ops';
global.RESOURCE_ENERGY = RESOURCE_ENERGY;
global.RESOURCE_BATTERY = RESOURCE_BATTERY;
global.RESOURCE_OPS = RESOURCE_OPS;
global.OK = 0;
global.MY_ROOMS = ['E37S16', 'E36S16'];
global.log = {a() {}, i() {}, w() {}, e() {}};
global.roomLink = (name) => name;
global.Game = {
    time: 100,
    map: {getRoomLinearDistance: () => 5},
    market: {calcTransactionCost: (amount) => Math.ceil(amount * (1 - Math.exp(-5 / 30)))},
    rooms: {},
};

const tt = require(path.join(__dirname, '../default/modules/terminal/termTransfers.js'));

function makeRoom(name, raw) {
    const store = {energy: raw};
    return {
        name,
        raw,
        memory: {},
        store,
        terminal: {
            store: {
                energy: raw,
                getFreeCapacity: () => 300000,
                getUsedCapacity: () => 0,
            },
        },
    };
}

function runSend(rawEnergy, amount) {
    const from = makeRoom('E37S16', rawEnergy);
    const to = makeRoom('E36S16', 0);
    Game.rooms = {E37S16: from, E36S16: to};
    const sent = [];
    const terminal = {
        pos: {roomName: 'E37S16'},
        room: from,
        store: from.terminal.store,
        send(resource, amt, dest) {
            sent.push({resource, amt, dest});
            return global.OK;
        },
    };
    const ok = tt.executeTransfer(terminal, {
        from: 'E37S16',
        to: 'E36S16',
        resource: RESOURCE_ENERGY,
        amount,
        kind: 'resource',
    });
    return {ok, sent};
}

function testDonorAtFloorDoesNotSend() {
    // 155k raw against a 150k target leaves 5k spare. A 10k send would drop below the floor.
    const r = runSend(155000, 10000);
    assert.strictEqual(r.ok, false, 'donor at 155k raw must not send 10k below its 150k target');
    assert.strictEqual(r.sent.length, 0, 'no terminal.send call when the send breaks the floor');
}

function testSendBelowFloorIsClampedNotOverdrawn() {
    // Whatever amount survives must leave raw energy at or above the floor after amount + fee.
    const raw = 155000;
    const spare = raw - (TARGET + BALANCE_EXIT);
    const r = runSend(raw, 10000);
    if (r.ok) {
        const sentAmt = r.sent[0].amt;
        const fee = Math.ceil(sentAmt * (1 - Math.exp(-5 / 30)));
        assert.ok(sentAmt + fee <= spare, 'amount plus fee must fit inside the spare above the floor');
    }
}

function testWellAboveFloorStillSends() {
    const r = runSend(400000, 10000);
    assert.strictEqual(r.ok, true, 'donor well above the floor still sends');
    assert.strictEqual(r.sent.length, 1, 'one terminal.send call');
    assert.strictEqual(r.sent[0].amt, 10000, 'full 10k send when spare covers amount plus fee');
}

function testEnergySpareAboveFloorHelper() {
    assert.strictEqual(typeof tt.executeTransfer, 'function', 'executeTransfer must be exported for regression tests');
    assert.strictEqual(typeof tt.energySpareAboveFloor, 'function', 'energySpareAboveFloor must be exported');
    const room = makeRoom('E37S16', 155000);
    const info = tt.energySpareAboveFloor(room);
    assert.strictEqual(info.target, TARGET, 'helper reports the operating target');
    assert.strictEqual(info.floor, TARGET + BALANCE_EXIT, 'helper floor is target plus balance exit');
    assert.strictEqual(info.spare, 5000, '155k raw leaves 5k spare above a 150k floor');
}

const tests = [
    testDonorAtFloorDoesNotSend,
    testSendBelowFloorIsClampedNotOverdrawn,
    testWellAboveFloorStillSends,
    testEnergySpareAboveFloorHelper,
];

let failed = 0;
for (const t of tests) {
    try {
        t();
        console.log('PASS ' + t.name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + t.name + ' - ' + e.message);
    }
}
process.exitCode = failed ? 1 : 0;

// ---------------------------------------------------------------------------
// Consolidated duplicate harnesses (SB-300 audit). Each original file is kept
// verbatim under test/fixtures/consolidated/ (not a gate entry itself) and run
// here as its own node process from test/, exactly as the gate ran it before,
// so every original assertion still gates.
// ---------------------------------------------------------------------------
(function runConsolidatedHarnesses() {
    const __cPath = require('path');
    const __cSpawn = require('child_process').spawnSync;
    const __cNames = ["term-transfer-energy-floor-harness.js"];
    const __cPreload = __cPath.join(__dirname, 'screeps-resolve.js');
    const __cArgs = require('fs').existsSync(__cPreload) ? ['-r', __cPreload] : [];
    let __cFailed = 0;
    for (const __cName of __cNames) {
        const __cFile = __cPath.join(__dirname, 'fixtures', 'consolidated', __cName);
        const __cRunner = __cPath.join(__dirname, 'fixtures', 'consolidated', 'run-as-test.js');
        const __cRes = __cSpawn(process.execPath, __cArgs.concat([__cRunner, __cFile, __cName]), {
            cwd: __cPath.join(__dirname, '..'), encoding: 'utf8', timeout: 55000,
        });
        const __cOut = String(__cRes.stdout || '') + String(__cRes.stderr || '');
        if (__cOut.trim()) console.log(__cOut.replace(/\s+$/, ''));
        if (__cRes.status === 0 && !__cRes.error) {
            console.log('PASS consolidated ' + __cName);
        } else {
            __cFailed++;
            console.log('FAIL consolidated ' + __cName + ' (status ' + __cRes.status + (__cRes.error ? ', ' + __cRes.error.message : '') + ')');
        }
    }
    if (__cFailed) process.exitCode = 1;
    else console.log('consolidated harnesses ok (' + __cNames.length + ')');
})();
