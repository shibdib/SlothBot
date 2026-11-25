/*
 * Warehouse plan guard: a cached balancing plan is reused only while its
 * destination can still take the load and the plan is within its TTL.
 * No Screeps VM. Run: node test/warehouse-plan-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE_LAB_TECH = path.join(ROOT, 'default/roles/role.labTech.js');
const origRequire = Module.prototype.require;

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    'module.factoryController': {},
    termKeep: {},
    termCache: {getCachedMyOrders: function () { return {}; }},
    'module.colonyProfile': {},
    spawnFlow: {},
    termTransfers: {
        allyNeedAmount: function () { return 0; },
        allyNeedFingerprint: function () { return ''; },
        shouldStageAllyEnergy: function () { return false; },
    },
    spawnHub: {},
    bodyHelpers: {},
    // Later cpu-pass labTech requires module.boostClaim (#84). No claims in these cases.
    'module.boostClaim': {
        claimRejectsResource: function () { return false; },
        planHaul: function () { return {empty: null, mineral: null, energy: null}; },
        mineralFree: function (lab, res) {
            if (lab && lab.store && typeof lab.store.getFreeCapacity === 'function') {
                const n = lab.store.getFreeCapacity(res);
                if (typeof n === 'number' && n > 0) return n;
            }
            return 0;
        },
        energyNeed: function () { return 0; },
        isLocked: function () { return false; },
        clearClaim: function () {},
        sweep: function () { return 'clear'; },
    },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.RESOURCE_ENERGY = 'energy';
global.Game = {time: 1000, cpu: {getUsed: function () { return 0; }}, getObjectById: function () { return null; }};
const objects = {};
global.Game.getObjectById = function (id) { return objects[id] || null; };

const heaps = {};
global.roomHeap = function (name) {
    if (!heaps[name]) heaps[name] = {};
    return heaps[name];
};

const RoleLabTech = require(ROLE_LAB_TECH);
const warehouseTaskFromCache = RoleLabTech.warehouseTaskFromCache;
const planWarehouseTask = RoleLabTech.planWarehouseTask;
const WAREHOUSE_PLAN_TTL = RoleLabTech.WAREHOUSE_PLAN_TTL;
const BALANCE_MIN_TRANSFER = RoleLabTech.BALANCE_MIN_TRANSFER;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeStore(contents, free) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function () { return free; };
    data.getUsedCapacity = function () {
        let n = 0;
        for (const key in data) {
            if (typeof data[key] === 'number') n += data[key];
        }
        return n;
    };
    return data;
}

function setStructures(srcFree, dstFree) {
    objects.src = {id: 'src', store: makeStore({XLHO2: 5000}, srcFree)};
    objects.dst = {id: 'dst', store: makeStore({}, dstFree)};
}

function makeRoom() {
    return {
        name: 'E1N1',
        storage: {id: 'src', store: objects.src.store},
        terminal: {id: 'dst', store: objects.dst.store},
        factory: null,
    };
}

function plan() {
    return {withdrawTarget: 'src', deliveryTarget: 'dst', resource: 'XLHO2', amount: 500};
}

// --- warehouseTaskFromCache: destination free capacity ----------------------

setStructures(100000, 0);
assert(warehouseTaskFromCache(plan(), 1000) === null,
    'a full destination rejects a cached non-swap plan');

setStructures(100000, BALANCE_MIN_TRANSFER - 1);
assert(warehouseTaskFromCache(plan(), 1000) === null,
    'a destination below the transfer minimum rejects a cached non-swap plan');

setStructures(100000, BALANCE_MIN_TRANSFER);
const ok = warehouseTaskFromCache(plan(), 1000);
assert(ok && ok.withdrawTarget === 'src' && ok.deliveryTarget === 'dst' && ok.resource === 'XLHO2',
    'a destination with room and a source still holding the resource reuses the plan');

setStructures(100000, 0);
const swapPlan = {
    withdrawTarget: 'src',
    deliveryTarget: 'dst',
    resource: 'XLHO2',
    amount: 500,
    swapReverse: {withdrawTarget: 'dst', deliveryTarget: 'src', resource: 'energy', amount: 500},
};
assert(warehouseTaskFromCache(swapPlan, 1000) !== null,
    'a swap plan may reuse even when its destination starts full');

// --- planWarehouseTask: reuse and TTL ---------------------------------------

Game.time = 1000;

heaps.E1N1 = {};
setStructures(100000, 0);
heaps.E1N1.warehousePlan = plan();
heaps.E1N1.warehousePlanTick = Game.time;
let got = planWarehouseTask(makeRoom(), 1000);
assert(got === null, 'planWarehouseTask returns null for a full destination');
assert(heaps.E1N1.warehousePlan === null || heaps.E1N1.warehousePlan === undefined,
    'a rejected live plan is cleared from the heap');

heaps.E1N1 = {};
setStructures(100000, 5000);
heaps.E1N1.warehousePlan = plan();
heaps.E1N1.warehousePlanTick = Game.time;
got = planWarehouseTask(makeRoom(), 1000);
assert(got && got.deliveryTarget === 'dst' && got.resource === 'XLHO2',
    'a fresh live plan with destination room is reused');
assert(heaps.E1N1.warehousePlan != null, 'a reused live plan stays in the heap');

heaps.E1N1 = {};
setStructures(100000, 5000);
heaps.E1N1.warehousePlan = plan();
heaps.E1N1.warehousePlanTick = Game.time - WAREHOUSE_PLAN_TTL;
got = planWarehouseTask(makeRoom(), 1000);
assert(got === null, 'a live plan at the TTL age is rejected even when src and dest look valid');
assert(heaps.E1N1.warehousePlan === null || heaps.E1N1.warehousePlan === undefined,
    'a stale live plan is cleared from the heap');

if (failed) {
    console.error(failed + ' failed');
    console.error('warehouse-plan-harness: FAIL');
    process.exit(1);
}
console.log('warehouse-plan-harness: PASS');
process.exit(0);
