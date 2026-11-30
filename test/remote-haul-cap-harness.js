'use strict';
/*
 * Harness for the remote hauler carry cap.
 * Run with node. Exits 1 on any failed assertion.
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

// Stubs for bare-name modules the functions under test touch.
const stubs = {
    spawnCounts: {haulerCarryCapacity: (creep) => creep.capacity || 0},
    bodyHelpers: {
        remoteHaulerMinCarry: () => 4,
        remoteHaulerBodyCarry: () => 4,
    },
    remoteMining: {
        nextHaulerCarryParts: () => 25,
        planHaulerCount: () => 2,
        nextHaulerPays: () => true,
    },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (request.startsWith('.') || path.isAbsolute(request) || Module.builtinModules.includes(request)) {
        return origLoad.call(this, request, parent, isMain);
    }
    return {};
};

global.CARRY_CAPACITY = 50;
global.INTEL = {};
global.ROOM_REMOTE_TARGETS = {};
global.CREEP_QUEUES = {};
global.Memory = {};
global.Game = {time: 1000, cpu: {getUsed: () => 0, bucket: 10000}, rooms: {}, getObjectById: () => null};

const spawnRemote = require(path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnRemote.js'));
const {haulCarryCap, fitHaulBody, sourceNeedsHaulerSpawn} = spawnRemote;

function haulers(n, capacity) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({id: 'h' + i, name: 'h' + i, capacity: capacity});
    return out;
}

function opts(over) {
    return Object.assign({
        assignedHaulers: [], expiring: 0, targetCapacity: 1882, maxCarryPerHauler: 32,
        maxHaulers: 4, padBuilt: true, rate: 10, walk: 30, onRoads: true, level: 6,
        slots: 0, allowed: 2, urgent: false, starved: false,
        queuedHaulers: 0, queuedCarry: 0, dest: 'E41S27', sourceId: 'src1234',
    }, over);
}

const tests = [];
function test(name, fn) {
    tests.push({name: name, fn: fn});
}

test('(a) have 3800 over need 1882 spawns nothing, including urgent', () => {
    const o = opts({assignedHaulers: haulers(4, 950), slots: 4, maxHaulers: 6, allowed: 6});
    assert.strictEqual(sourceNeedsHaulerSpawn(o), false);
    assert.strictEqual(sourceNeedsHaulerSpawn(Object.assign({}, o, {urgent: true})), false);
});

test('(b) have 0 over need 1882 still spawns', () => {
    assert.strictEqual(sourceNeedsHaulerSpawn(opts({})), true);
    assert.strictEqual(fitHaulBody(0, 1882, haulCarryCap(1882), 25), 25);
});

test('(c) have 3800 under need 5264 spawns a body that stays under the cap', () => {
    const cap = haulCarryCap(5264);
    assert.strictEqual(cap, 6317);
    const o = opts({
        targetCapacity: 5264, assignedHaulers: haulers(4, 950),
        slots: 4, maxHaulers: 6, allowed: 6,
    });
    assert.strictEqual(sourceNeedsHaulerSpawn(o), true);
    const parts = fitHaulBody(3800, 5264, cap, 60);
    assert.ok(parts > 0, 'a top-up body is queued');
    assert.ok(3800 + parts * 50 <= cap, 'have + body stays within ceil(5264 * 1.2)');
    assert.strictEqual(fitHaulBody(3800, 5264, cap, 25), 25);
});

test('(d) min-body fallback never pushes have over the cap', () => {
    assert.strictEqual(fitHaulBody(3800, 1882, haulCarryCap(1882), 2), 0);
    assert.strictEqual(fitHaulBody(6300, 5264, haulCarryCap(5264), 2), 0);
    assert.strictEqual(fitHaulBody(2000, 5264, haulCarryCap(5264), 2), 2);
    const sized = fitHaulBody(6000, 7000, haulCarryCap(7000), 60);
    assert.strictEqual(sized, 48);
    assert.ok(6000 + sized * 50 <= haulCarryCap(7000));
});

test('(e) haulCarryCap(1000) === 1200', () => {
    assert.strictEqual(haulCarryCap(1000), 1200);
});

let failed = 0;
for (const t of tests) {
    try {
        t.fn();
        console.log('ok   ' + t.name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ': ' + e.message);
    }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
if (failed) process.exitCode = 1;
