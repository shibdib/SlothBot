'use strict';
/*
 * obsmemo1 — observer heavy-intel budget harness.
 * Loads the observer module in a vm sandbox and asserts the cross-observer memo,
 * the planner CPU gate, observeRoom issuance, and claim/support exemption.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, '..', 'default', 'modules', 'module.observerController.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function freshWorld() {
    return {cpuUsed: 0, cacheCalls: {}, planner: 0, observeRoom: []};
}

function freshCtx(world) {
    const ctx = {
        console,
        require: (name) => {
            if (name === 'tools.profiler') {
                return {
                    registerFN: (fn) => fn,
                    registerClass: () => {},
                    registerObject: () => {},
                };
            }
            return {};
        },
        module: {exports: {}},
        CREEP_LIFE_TIME: 1500,
        INTEL: {},
        Memory: {},
        Game: {
            time: 1000,
            rooms: {},
            cpu: {
                limit: 20,
                tickLimit: 500,
                getUsed: () => world.cpuUsed,
            },
        },
    };
    ctx.global = ctx;
    vm.createContext(ctx);
    vm.runInContext(SRC, ctx, {filename: SRC_PATH});
    return ctx;
}

function fakeRoom(world, name, cost) {
    return {
        name,
        sources: [],
        controller: null,
        cacheRoomIntel() {
            world.cacheCalls[name] = (world.cacheCalls[name] || 0) + 1;
            world.cpuUsed += cost;
        },
    };
}

// One observe cycle for home E48S24 observing `target`.
// cost === null means the target is not in vision (observed room missing).
function observeOnce(ctx, world, target, time, cost) {
    ctx.Game.time = time;
    world.cpuUsed = 0;
    ctx._obsIntelSpent = 0;
    if (cost !== null) ctx.Game.rooms[target] = fakeRoom(world, target, cost);
    else delete ctx.Game.rooms[target];
    const state = {observedRooms: {E48S24: target}, observeAttempts: {}};
    const observer = {
        operationPlanner() { world.planner++; },
        observeRoom(r) { world.observeRoom.push(r); },
    };
    const ctl = vm.runInContext('new ObserverControl()', ctx);
    return ctl.processPreviousObservation('E48S24', observer, state, time);
}

function testSecondRefreshWithinWindowSkipped() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    observeOnce(ctx, world, 'E49S24', 1010, 2);
    assert(world.cacheCalls['E49S24'] === 1, 'second heavy refresh within 75 ticks is skipped');
}

function testRefreshAllowedAfterWindow() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    observeOnce(ctx, world, 'E49S24', 1080, 2);
    assert(world.cacheCalls['E49S24'] === 2, 'heavy refresh resumes after the 75 tick window');
}

function testGlobalResetClearsMemo() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    delete ctx._obsHeavyMemo; // simulate global reset
    observeOnce(ctx, world, 'E49S24', 1010, 2);
    assert(world.cacheCalls['E49S24'] === 2, 'global reset clears memo and first refresh runs again');
}

function testPlannerSkippedWhenIntelCpuHigh() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    observeOnce(ctx, world, 'E49S24', 1000, 8);
    assert(world.planner === 0, 'operationPlanner not called when intelCpu is high');
}

function testPlannerRunsWhenIntelCpuLow() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    observeOnce(ctx, world, 'E49S24', 1000, 1);
    assert(world.planner === 1, 'operationPlanner still runs when intelCpu is cheap');
}

function testObserveRoomStillIssued() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    // Target no longer visible: retry path must still issue observeRoom.
    observeOnce(ctx, world, 'E49S24', 1010, null);
    assert(world.observeRoom.indexOf('E49S24') !== -1, 'observeRoom still issued when room not in vision');
}

function testClaimTargetNotBlockedByMemo() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    ctx.Memory.claimTarget = {room: 'E49S24'};
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    observeOnce(ctx, world, 'E49S24', 1010, 2);
    assert(world.cacheCalls['E49S24'] === 2, 'claim target is not blocked by the memo');
}

function testSupportTargetNotBlockedByMemo() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    // Production is a Set, but a leftover Array stub must not throw.
    ctx.getIntelIndexes = () => ({requestingSupport: ['E49S24']});
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    observeOnce(ctx, world, 'E49S24', 1010, 2);
    assert(world.cacheCalls['E49S24'] === 2, 'requesting-support Array stub is not blocked by the memo');
}

function testSupportTargetSetNotBlockedByMemo() {
    const world = freshWorld();
    const ctx = freshCtx(world);
    ctx.getIntelIndexes = () => ({requestingSupport: new Set(['E49S24'])});
    observeOnce(ctx, world, 'E49S24', 1000, 2);
    observeOnce(ctx, world, 'E49S24', 1010, 2);
    assert(world.cacheCalls['E49S24'] === 2, 'requesting-support Set is not blocked by the memo');
}

const tests = [
    testSecondRefreshWithinWindowSkipped,
    testRefreshAllowedAfterWindow,
    testGlobalResetClearsMemo,
    testPlannerSkippedWhenIntelCpuHigh,
    testPlannerRunsWhenIntelCpuLow,
    testObserveRoomStillIssued,
    testClaimTargetNotBlockedByMemo,
    testSupportTargetNotBlockedByMemo,
    testSupportTargetSetNotBlockedByMemo,
];

for (const t of tests) {
    try {
        t();
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ' threw: ' + (e && e.message));
    }
}

if (failed) {
    process.exitCode = 1;
    console.error('observer-intel-budget-harness: ' + failed + ' failure(s)');
} else {
    console.log('observer-intel-budget-harness: PASS (' + tests.length + ' tests)');
}
