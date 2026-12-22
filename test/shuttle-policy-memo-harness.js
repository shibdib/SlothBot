'use strict';
/*
 * Shuttle policy memo: one warehouse / pad / tower snapshot per room per tick.
 * Loads the real default/roles/role.shuttle.js with stubbed spawnFlow helpers.
 * Run: node test/shuttle-policy-memo-harness.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const ROLE_FILE = path.join(ROOT, 'default', 'roles', 'role.shuttle.js');

const OK = 0;
const ERR_NOT_IN_RANGE = -9;
const TOWER_FILL_URGENT = 500;

global.OK = OK;
global.ERR_NOT_IN_RANGE = ERR_NOT_IN_RANGE;
global.RESOURCE_ENERGY = 'energy';
global.ICONS = {haul: ''};
global.Game = {time: 1, cpu: {getUsed() { return 0; }}};

const flow = {preferCalls: 0, lowestCalls: 0};

function resetFlow() {
    flow.preferCalls = 0;
    flow.lowestCalls = 0;
}

function tick(t) {
    global.Game.time = t;
}

const spawnFlowStub = {
    TOWER_FILL_URGENT: TOWER_FILL_URGENT,
    resolveColonyWarehouse(room) {
        return room.storage || room.terminal || null;
    },
    colonyControllerPadDump(room) {
        if (room.controller.level >= 8) return null;
        const pad = room.pad;
        return pad && pad.store.getFreeCapacity(RESOURCE_ENERGY) > 0 ? pad : null;
    },
    // Mirrors the real helper: it walks myCreeps to look for a live upgrader.
    shouldPreferControllerPad(room) {
        flow.preferCalls++;
        const creeps = room.myCreeps;
        if (creeps.length < 0) return false;
        return room.preferPad === true;
    },
    spawnEnergyHungry(room) {
        return room.hungry === true;
    },
    roomTowerThreat(room) {
        return room.threat === true;
    },
    towerFillFloor(room) {
        return room.threat === true ? 950 : 900;
    },
    closestTowerUnder(pos, room, floor) {
        let best = null;
        let bestRange = 999;
        for (const t of room.towers) {
            if (t.store.energy >= floor) continue;
            const r = Math.max(Math.abs(pos.x - t.x), Math.abs(pos.y - t.y));
            if (r < bestRange) {
                best = t;
                bestRange = r;
            }
        }
        return best;
    },
    lowestTowerUnder(room, floor) {
        flow.lowestCalls++;
        let best = null;
        let bestEnergy = Infinity;
        for (const t of room.towers) {
            const e = t.store.energy;
            if (e >= floor) continue;
            if (e < bestEnergy) {
                best = t;
                bestEnergy = e;
            }
        }
        return best;
    },
};

const profilerStub = {
    registerClass() {},
    registerFN(fn) { return fn; },
};

const lowPowerStub = {
    workerShouldIdle() { return false; },
    isOn(room) { return !!(room && room.lowPower); },
};

const pathMoveStub = {
    settleWaiter() { return false; },
};

const stubs = {
    'tools.profiler': profilerStub,
    'module.lowPower': lowPowerStub,
    pathMove: pathMoveStub,
    spawnFlow: spawnFlowStub,
};

function stubRequire(name) {
    if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
    throw new Error('unexpected require ' + name);
}

function loadShuttle() {
    const src = fs.readFileSync(ROLE_FILE, 'utf8');
    const mod = {exports: {}};
    const wrapper = vm.runInThisContext(
        '(function (require, module, exports) {\n' + src + '\n})',
        {filename: ROLE_FILE}
    );
    wrapper(stubRequire, mod, mod.exports);
    return mod.exports;
}

const RoleShuttle = loadShuttle();

function makeRoom(name, o) {
    o = o || {};
    const room = {
        name: name,
        controller: {level: o.rcl || 6, my: true},
        storage: {id: 'storage-' + name, store: {energy: o.storageEnergy || 0}},
        pad: {id: 'pad-' + name, store: {energy: 300, getFreeCapacity() { return 1000; }}},
        towers: o.towers || [],
        preferPad: o.preferPad === true,
        hungry: o.hungry === true,
        threat: o.threat === true,
        lowPower: false,
        walks: 0,
    };
    if (o.noPad) room.pad = null;
    const creeps = [];
    Object.defineProperty(room, 'myCreeps', {
        get() {
            room.walks++;
            return creeps;
        },
    });
    return room;
}

function makeShuttle(name, room, energy) {
    const creep = {
        name: name,
        room: room,
        memory: {colony: room.name, role: 'shuttle'},
        pos: {x: 10, y: 10, roomName: room.name, getRangeTo() { return 1; }},
        store: {energy: energy},
        transfers: [],
        withdrawals: [],
        deliveries: 0,
        say() {},
        opportunisticFill() { return false; },
        shibMove() { return OK; },
        idleFor() { return true; },
        haulerDelivery() {
            creep.deliveries++;
            return true;
        },
        transfer(target) {
            creep.transfers.push(target.id);
            return OK;
        },
        withdraw(target) {
            creep.withdrawals.push(target.id);
            return OK;
        },
    };
    Object.defineProperty(creep.store, 'getUsedCapacity', {
        value() { return energy; },
    });
    return creep;
}

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

check('two shuttles in one room share one myCreeps walk per tick', () => {
    tick(100);
    resetFlow();
    const room = makeRoom('W1N1', {preferPad: true});
    const a = makeShuttle('sa', room, 200);
    const b = makeShuttle('sb', room, 200);
    new RoleShuttle(a);
    new RoleShuttle(b);
    assert.strictEqual(room.walks, 1, 'myCreeps walked once for two shuttles');
    assert.strictEqual(flow.preferCalls, 1, 'preferPad decided once for the room');
    assert.deepStrictEqual(a.transfers, ['pad-W1N1'], 'first shuttle fills the pad');
    assert.deepStrictEqual(b.transfers, ['pad-W1N1'], 'second shuttle fills the pad from the same snapshot');

    tick(101);
    new RoleShuttle(makeShuttle('sc', room, 200));
    assert.strictEqual(room.walks, 2, 'a new tick recomputes the walk');
    assert.strictEqual(flow.preferCalls, 2, 'a new tick recomputes preferPad');
});

check('spawn-hungry room delivers to spawn/extensions before the pad', () => {
    tick(200);
    resetFlow();
    const room = makeRoom('W2N2', {preferPad: true, hungry: true});
    const s = makeShuttle('s2', room, 200);
    new RoleShuttle(s);
    assert.strictEqual(s.deliveries, 1, 'hauler delivery runs first while spawn is hungry');
    assert.deepStrictEqual(s.transfers, [], 'pad is not touched while spawn is hungry');
});

check('preferPad false sends energy to the warehouse', () => {
    tick(300);
    resetFlow();
    const room = makeRoom('W3N3', {preferPad: false});
    const s = makeShuttle('s3', room, 200);
    new RoleShuttle(s);
    assert.deepStrictEqual(s.transfers, ['storage-W3N3'], 'warehouse gets the load when pad is not preferred');
});

check('RCL8 room skips the pad without asking preferPad', () => {
    tick(400);
    resetFlow();
    const room = makeRoom('W4N4', {rcl: 8, preferPad: true});
    const s = makeShuttle('s4', room, 200);
    new RoleShuttle(s);
    assert.strictEqual(flow.preferCalls, 0, 'no pad means preferPad is never asked');
    assert.deepStrictEqual(s.transfers, ['storage-W4N4'], 'RCL8 load goes to the warehouse');
});

check('missing pad skips the pad without asking preferPad', () => {
    tick(500);
    resetFlow();
    const room = makeRoom('W5N5', {preferPad: true, noPad: true});
    const s = makeShuttle('s5', room, 200);
    new RoleShuttle(s);
    assert.strictEqual(flow.preferCalls, 0, 'missing pad means preferPad is never asked');
    assert.deepStrictEqual(s.transfers, ['storage-W5N5'], 'load goes to the warehouse');
});

check('tower under the urgent floor is served before the pad', () => {
    tick(600);
    resetFlow();
    const tower = {id: 'tower-W6N6', x: 12, y: 10, store: {energy: 300}};
    const room = makeRoom('W6N6', {preferPad: true, towers: [tower]});
    const s = makeShuttle('s6', room, 200);
    new RoleShuttle(s);
    assert.strictEqual(s.transfers[0], 'tower-W6N6', 'low tower gets energy first');
});

check('threat floor still tops up a tower the peace floor would skip', () => {
    tick(700);
    resetFlow();
    const tower = {id: 'tower-W7N7', x: 12, y: 10, store: {energy: 920}};
    const room = makeRoom('W7N7', {preferPad: true, threat: true, towers: [tower]});
    const s = makeShuttle('s7', room, 200);
    new RoleShuttle(s);
    assert.strictEqual(s.transfers[0], 'tower-W7N7', 'under threat the 950 floor applies');
});

check('peace floor does not pull a tower ahead of the pad', () => {
    tick(800);
    resetFlow();
    const tower = {id: 'tower-W8N8', x: 12, y: 10, store: {energy: 700}};
    const room = makeRoom('W8N8', {preferPad: true, towers: [tower]});
    const s = makeShuttle('s8', room, 200);
    new RoleShuttle(s);
    assert.strictEqual(s.transfers[0], 'pad-W8N8', 'tower above the urgent floor waits behind the pad');
});

check('two empty shuttles share one tower-floor lookup per tick', () => {
    tick(900);
    resetFlow();
    const tower = {id: 'tower-W9N9', x: 12, y: 10, store: {energy: 300}};
    const room = makeRoom('W9N9', {storageEnergy: 5000, towers: [tower]});
    const a = makeShuttle('pa', room, 0);
    const b = makeShuttle('pb', room, 0);
    new RoleShuttle(a);
    new RoleShuttle(b);
    assert.strictEqual(flow.lowestCalls, 1, 'lowestTowerUnder runs once for the room');
    assert.deepStrictEqual(a.withdrawals, ['storage-W9N9'], 'first shuttle pulls from storage');
    assert.deepStrictEqual(b.withdrawals, ['storage-W9N9'], 'second shuttle pulls from storage');

    tick(901);
    new RoleShuttle(makeShuttle('pc', room, 0));
    assert.strictEqual(flow.lowestCalls, 2, 'a new tick recomputes the tower lookup');
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
