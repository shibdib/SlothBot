'use strict';

/*
 * Regression: upgraders next to a controller link/container withdraw from an
 * adjacent source that holds energy. Cases cover link-first, container-first,
 * fall-through on a link error, single-source adjacency, and no source.
 */

const Module = require('module');
const path = require('path');
const assert = require('assert');

const stubs = {
    'tools.profiler': {registerClass() {}},
    bodyEconomic: {
        planUpgraderNeed: () => ({count: 0, maxWork: 0}),
        funnelSpendHeld: () => false,
    },
    bodyHelpers: {
        liveControllerLink: () => null,
        roomExpectsUpgradePad: () => false,
    },
    planUtils: {
        pickLinkUpgradeStand: () => null,
        pickContainerUpgradeStand: () => null,
        linkUpgradeStandPenalty: () => 0,
    },
    pathUtils: {
        clearTrailerTowState() {},
    },
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

global.Game = {time: 1};
global.RESOURCE_ENERGY = 'energy';
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.WORK = 'work';
global.MOVE = 'move';

const RoleUpgrader = require(path.join(__dirname, '../default/roles/role.upgrader.js'));
Module._load = origLoad;

function at(x, y) {
    return {
        x: x,
        y: y,
        isNearTo(o) {
            const p = o.pos || o;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y)) <= 1;
        },
    };
}

function structure(id, x, y, energy) {
    return {id: id, pos: at(x, y), store: {energy: energy}};
}

function makeCreep(free, withdrawFn) {
    const calls = [];
    return {
        pos: at(10, 10),
        store: {getFreeCapacity: () => free},
        withdraw(target) {
            calls.push(target.id);
            return withdrawFn ? withdrawFn(target) : OK;
        },
        calls: calls,
    };
}

function upgrader(creep, link, container) {
    const u = Object.create(RoleUpgrader.prototype);
    u.creep = creep;
    u.room = {level: 8};
    u.link = link;
    u.container = container;
    return u;
}

// Advance the tick so the per-tick feed cache cannot leak between cases.
function nextTick() {
    Game.time += 1;
}

const ADJ_LINK = (energy) => structure('l', 11, 10, energy);
const ADJ_CONT = (energy) => structure('c', 10, 11, energy);
const FAR_LINK = (energy) => structure('l', 30, 30, energy);
const FAR_CONT = (energy) => structure('c', 30, 31, energy);

const cases = [];

cases.push(function nextToBothLinkEmptyContainerStocked() {
    nextTick();
    const creep = makeCreep(50);
    const u = upgrader(creep, ADJ_LINK(0), ADJ_CONT(500));
    assert.strictEqual(u.canWithdrawHere(), true);
    assert.strictEqual(u.withdraw(), OK);
    assert.deepStrictEqual(creep.calls, ['c']);
});

cases.push(function nextToBothLinkPartialContainerCanFill() {
    nextTick();
    const creep = makeCreep(50);
    const u = upgrader(creep, ADJ_LINK(30), ADJ_CONT(500));
    assert.strictEqual(u.withdraw(), OK);
    assert.deepStrictEqual(creep.calls, ['c']);
});

cases.push(function nextToBothBothCanFillPrefersLink() {
    nextTick();
    const creep = makeCreep(50);
    const u = upgrader(creep, ADJ_LINK(800), ADJ_CONT(800));
    assert.strictEqual(u.withdraw(), OK);
    assert.deepStrictEqual(creep.calls, ['l']);
});

cases.push(function linkWithdrawErrorFallsThroughToContainer() {
    nextTick();
    const creep = makeCreep(50, (target) => (target.id === 'l' ? -1 : OK));
    const u = upgrader(creep, ADJ_LINK(800), ADJ_CONT(800));
    assert.strictEqual(u.withdraw(), OK);
    assert.deepStrictEqual(creep.calls, ['l', 'c']);
});

cases.push(function containerOnlyAdjacent() {
    nextTick();
    const creep = makeCreep(50);
    const u = upgrader(creep, FAR_LINK(500), ADJ_CONT(500));
    assert.strictEqual(u.canWithdrawHere(), true);
    assert.strictEqual(u.withdraw(), OK);
    assert.deepStrictEqual(creep.calls, ['c']);
});

cases.push(function nextToNeitherNoWithdraw() {
    nextTick();
    const creep = makeCreep(50);
    const u = upgrader(creep, FAR_LINK(500), FAR_CONT(500));
    assert.strictEqual(u.canWithdrawHere(), false);
    u.withdraw();
    assert.deepStrictEqual(creep.calls, []);
});

cases.push(function nextToBothEmptyNoWithdraw() {
    nextTick();
    const creep = makeCreep(50);
    const u = upgrader(creep, ADJ_LINK(0), ADJ_CONT(0));
    assert.strictEqual(u.canWithdrawHere(), false);
    u.withdraw();
    assert.deepStrictEqual(creep.calls, []);
});

let failed = 0;
for (const fn of cases) {
    try {
        fn();
        console.log('ok - ' + fn.name);
    } catch (e) {
        failed++;
        console.error('FAIL - ' + fn.name + ': ' + (e && e.message));
    }
}

if (failed) {
    console.error(failed + ' of ' + cases.length + ' upgrader feed cases failed');
    process.exitCode = 1;
} else {
    console.log('all ' + cases.length + ' upgrader feed cases passed');
}
