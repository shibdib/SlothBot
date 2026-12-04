'use strict';
/*
 * Boot-skip widen harness (bsw1).
 * Loads default/main.js in a vm sandbox with stubbed modules and checks that:
 *   (a) the first BOOT_SKIP_TICKS loops after a global reset skip the heavy loop,
 *   (b) bootTickTowers and requestBootSegments run on those skipped ticks,
 *   (c) the load tick defers the full loop once, then the full loop resumes,
 *   (d) the skip window is bounded and does not repeat forever.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const MAIN_PATH = path.join(__dirname, '..', 'default', 'main.js');
const MAIN_SRC = fs.readFileSync(MAIN_PATH, 'utf8');

function loadMain() {
    const state = {
        logs: [],
        segInit: 0,
        towerCalls: 0,
        worldRuns: 0,
        requires: Object.create(null),
    };
    const room = {
        name: 'W1N1',
        controller: {my: true, level: 2},
        towers: [{}],
    };
    const stubs = {
        'require': {},
        'operation.scout': {},
        'operation.guard': {},
        'operation.roomDenial': {},
        'operation.borderPatrol': {},
        'operation.harass': {},
        'operation.remoteDenial': {},
        'operation.stronghold': {},
        'remoteCpu': {foldTick() {}},
        'remoteBudget': {refresh() {}},
        'squadEngine': {},
        'tools.misc': {tickLength() {}, cleanMemory() {}, status() {}},
        'main.world': function world() { state.worldRuns++; },
        'module.cleanup': {cleanup() {}},
        'module.segmentManager': {
            init() { state.segInit++; },
            retrieveIntel() { return true; },
            retrievePathing() { return true; },
            storeIntel() {},
            storePathing() {},
            storeAllyRequests() {},
            pinActive() {},
        },
        'tools.profiler': {wrap(fn) { return fn(); }, enable() {}},
        'module.cpuWatch': {startTick() {}, mark() {}, endTick() {}},
        'module.scheduler': {beginTick() {}},
        'module.memoryPersist': {
            finishTick() {},
            memorySourceFor() { return 'parse'; },
            sinceSave() { return 0; },
            statsWriteDue() { return false; },
        },
        'planStore': {tick() {}, flush() {}},
        'snapStore': {tick() {}, flush() {}},
        'invariants': {run() {}},
        'pathNetwork': {run() {}, flush() {}},
        'module.towerController': {towerController() { state.towerCalls++; }},
    };
    const sandbox = {
        console: {log() {}, error() {}},
        Game: {
            time: 100,
            cpu: {getUsed: () => 1, limit: 20, tickLimit: 500, bucket: 9000},
            rooms: {W1N1: room},
            spawns: {},
            creeps: {},
            shard: {name: 'shard3'},
        },
        Memory: {},
        RawMemory: {set() {}, _parsed: undefined},
        log: {
            a(m) { state.logs.push(String(m)); },
            i() {},
            d() {},
            e(m) { state.logs.push('ERR ' + m); },
        },
        INTEL: {},
        MY_USERNAME: 'tester',
        BUCKET_MAX: 10000,
        PROFILER_ENABLED: false,
        PIXEL_FARM: false,
        GENERATE_PIXELS: false,
        populateLOANlist() {},
        module: {exports: {}},
    };
    sandbox.global = sandbox;
    sandbox.require = function (name) {
        if (!(name in stubs)) throw new Error('require not stubbed: ' + name);
        state.requires[name] = (state.requires[name] || 0) + 1;
        return stubs[name];
    };
    vm.createContext(sandbox);
    vm.runInContext(MAIN_SRC, sandbox, {filename: 'default/main.js'});
    return {state: state, game: sandbox.Game, loop: sandbox.module.exports.loop};
}

function tick(ctx, t) {
    ctx.game.time = t;
    ctx.loop();
}

function skipLogs(logs) {
    return logs.filter((l) => l.indexOf('Global reset') === 0).length;
}

// (a), (b), (c): boot window of 3 skips, then a deferred load tick, then the loop.
function testWidenedBootSkip() {
    const ctx = loadMain();
    const s = ctx.state;

    tick(ctx, 100);
    assert(s.worldRuns === 0, 'tick 1: heavy world loop must not run during boot skip');
    assert(skipLogs(s.logs) === 1, 'tick 1: boot skip is logged');
    assert(!s.logs.some((l) => l.indexOf('ERR ') === 0), 'tick 1: no error logged during boot skip');

    tick(ctx, 101);
    tick(ctx, 102);
    assert(s.worldRuns === 0, 'ticks 1-3: heavy world loop skipped for the whole window');
    assert(skipLogs(s.logs) === 3, 'ticks 1-3: each boot skip tick is logged');
    assert(s.segInit === 3, 'ticks 1-3: boot segments requested on each skipped tick');
    assert(s.towerCalls === 3, 'ticks 1-3: towers fire on each boot skip tick');
    assert(s.requires['main.world'] === undefined, 'ticks 1-3: loadLoopModules does not run in the boot window');

    tick(ctx, 103);
    assert(s.requires['main.world'] === 1, 'tick 4: load tick runs loadLoopModules once');
    assert(s.worldRuns === 0, 'tick 4: load tick defers the full loop even with ample headroom');
    assert(skipLogs(s.logs) === 4, 'tick 4: deferred load tick is logged');
    assert(s.segInit === 4, 'tick 4: boot segments requested on the deferred tick');
    assert(s.towerCalls === 4, 'tick 4: towers fire on the deferred load tick');

    tick(ctx, 104);
    assert(s.worldRuns === 1, 'tick 5: full loop resumes after the load defer');

    tick(ctx, 105);
    assert(s.worldRuns === 2, 'tick 6: full loop keeps running');
    assert(skipLogs(s.logs) === 4, 'tick 6: no further skip logs once the loop is active');
}

// (d): the window is bounded; after it closes the loop runs every tick.
function testWindowIsBounded() {
    const ctx = loadMain();
    const s = ctx.state;

    for (let t = 100; t < 110; t++) tick(ctx, t);

    // Ticks 100-102 skip, 103 defers, 104-109 run the full loop.
    assert(s.worldRuns === 6, 'bounded window: full loop runs on every tick after the defer');
    assert(skipLogs(s.logs) === 4, 'bounded window: exactly 4 skip/defer ticks, no skipping forever');
    assert(s.segInit === 4, 'bounded window: boot segment requests stop after the window');
}

testWidenedBootSkip();
testWindowIsBounded();

if (failed) {
    console.error(`boot-skip-widen-harness: ${failed} failure(s)`);
    process.exitCode = 1;
} else {
    console.log('boot-skip-widen-harness: all asserts passed');
}
'use strict';
/*
 * Boot-skip widen harness (bsw1).
 * Loads default/main.js in a vm sandbox with stubbed modules and checks that:
 *   (a) the first BOOT_SKIP_TICKS loops after a global reset skip the heavy loop,
 *   (b) bootTickTowers and requestBootSegments run on those skipped ticks,
 *   (c) the load tick defers the full loop once, then the full loop resumes,
 *   (d) the skip window is bounded and does not repeat forever,
 *   (e) a failing world load is logged and retried on the next tick.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const MAIN_PATH = path.join(__dirname, '..', 'default', 'main.js');
const MAIN_SRC = fs.readFileSync(MAIN_PATH, 'utf8');

function loadMain(opts) {
    const o = opts || {};
    const state = {
        logs: [],
        segInit: 0,
        towerCalls: 0,
        worldRuns: 0,
        worldFailures: o.worldFailures || 0,
        requires: Object.create(null),
    };
    const room = {
        name: 'W1N1',
        controller: {my: true, level: 2},
        towers: [{}],
    };
    const stubs = {
        'require': {},
        'operation.scout': {},
        'operation.guard': {},
        'operation.roomDenial': {},
        'operation.borderPatrol': {},
        'operation.harass': {},
        'operation.remoteDenial': {},
        'operation.stronghold': {},
        'remoteCpu': {foldTick() {}},
        'remoteBudget': {refresh() {}},
        'squadEngine': {},
        'tools.misc': {tickLength() {}, cleanMemory() {}, status() {}},
        'main.world': function world() { state.worldRuns++; },
        'module.cleanup': {cleanup() {}},
        'module.segmentManager': {
            init() { state.segInit++; },
            retrieveIntel() { return true; },
            retrievePathing() { return true; },
            storeIntel() {},
            storePathing() {},
            storeAllyRequests() {},
            pinActive() {},
        },
        'tools.profiler': {wrap(fn) { return fn(); }, enable() {}},
        'module.cpuWatch': {startTick() {}, mark() {}, endTick() {}},
        'module.scheduler': {beginTick() {}},
        'module.memoryPersist': {
            finishTick() {},
            memorySourceFor() { return 'parse'; },
            sinceSave() { return 0; },
            statsWriteDue() { return false; },
        },
        'planStore': {tick() {}, flush() {}},
        'snapStore': {tick() {}, flush() {}},
        'invariants': {run() {}},
        'pathNetwork': {run() {}, flush() {}},
        'module.towerController': {towerController() { state.towerCalls++; }},
    };
    const sandbox = {
        console: {log() {}, error() {}},
        Game: {
            time: 100,
            cpu: {getUsed: () => 1, limit: 20, tickLimit: 500, bucket: 9000},
            rooms: {W1N1: room},
            spawns: {},
            creeps: {},
            shard: {name: 'shard3'},
        },
        Memory: {},
        RawMemory: {set() {}, _parsed: undefined},
        log: {
            a(m) { state.logs.push(String(m)); },
            i() {},
            d() {},
            e(m) { state.logs.push('ERR ' + m); },
        },
        INTEL: {},
        MY_USERNAME: 'tester',
        BUCKET_MAX: 10000,
        PROFILER_ENABLED: false,
        PIXEL_FARM: false,
        GENERATE_PIXELS: false,
        populateLOANlist() {},
        module: {exports: {}},
    };
    sandbox.global = sandbox;
    sandbox.require = function (name) {
        if (!(name in stubs)) throw new Error('require not stubbed: ' + name);
        state.requires[name] = (state.requires[name] || 0) + 1;
        if (name === 'main.world' && state.worldFailures > 0) {
            state.worldFailures--;
            throw new Error('main.world load failed');
        }
        return stubs[name];
    };
    vm.createContext(sandbox);
    vm.runInContext(MAIN_SRC, sandbox, {filename: 'default/main.js'});
    return {state: state, game: sandbox.Game, loop: sandbox.module.exports.loop};
}

function tick(ctx, t) {
    ctx.game.time = t;
    ctx.loop();
}

function skipLogs(logs) {
    return logs.filter((l) => l.indexOf('Global reset') === 0).length;
}

// (a), (b), (c): boot window of 3 skips, then a deferred load tick, then the loop.
function testWidenedBootSkip() {
    const ctx = loadMain();
    const s = ctx.state;

    tick(ctx, 100);
    assert(s.worldRuns === 0, 'tick 1: heavy world loop must not run during boot skip');
    assert(skipLogs(s.logs) === 1, 'tick 1: boot skip is logged');
    assert(!s.logs.some((l) => l.indexOf('ERR ') === 0), 'tick 1: no error logged during boot skip');

    tick(ctx, 101);
    tick(ctx, 102);
    assert(s.worldRuns === 0, 'ticks 1-3: heavy world loop skipped for the whole window');
    assert(skipLogs(s.logs) === 3, 'ticks 1-3: each boot skip tick is logged');
    assert(s.segInit === 3, 'ticks 1-3: boot segments requested on each skipped tick');
    assert(s.towerCalls === 3, 'ticks 1-3: towers fire on each boot skip tick');
    assert(s.requires['main.world'] === undefined, 'ticks 1-3: loadLoopModules does not run in the boot window');

    tick(ctx, 103);
    assert(s.requires['main.world'] === 1, 'tick 4: load tick runs loadLoopModules once');
    assert(s.worldRuns === 0, 'tick 4: load tick defers the full loop even with ample headroom');
    assert(skipLogs(s.logs) === 4, 'tick 4: deferred load tick is logged');
    assert(s.segInit === 4, 'tick 4: boot segments requested on the deferred tick');
    assert(s.towerCalls === 4, 'tick 4: towers fire on the deferred load tick');

    tick(ctx, 104);
    assert(s.worldRuns === 1, 'tick 5: full loop resumes after the load defer');

    tick(ctx, 105);
    assert(s.worldRuns === 2, 'tick 6: full loop keeps running');
    assert(skipLogs(s.logs) === 4, 'tick 6: no further skip logs once the loop is active');
}

// (d): the window is bounded; after it closes the loop runs every tick.
function testWindowIsBounded() {
    const ctx = loadMain();
    const s = ctx.state;

    for (let t = 100; t < 110; t++) tick(ctx, t);

    // Ticks 100-102 skip, 103 defers, 104-109 run the full loop.
    assert(s.worldRuns === 6, 'bounded window: full loop runs on every tick after the defer');
    assert(skipLogs(s.logs) === 4, 'bounded window: exactly 4 skip/defer ticks, no skipping forever');
    assert(s.segInit === 4, 'bounded window: boot segment requests stop after the window');
}

// (e): a throwing world load is logged, does not abort the tick, and retries next tick.
function testLoadFailureRetries() {
    const ctx = loadMain({worldFailures: 1});
    const s = ctx.state;

    for (let t = 100; t < 103; t++) tick(ctx, t);
    tick(ctx, 103);

    assert(s.worldRuns === 0, 'load failure: no full loop on the failed load tick');
    assert(s.logs.some((l) => l.indexOf('ERR loadLoopModules') === 0), 'load failure: error is logged');
    assert(s.requires['main.world'] === 1, 'load failure: main.world required once on the failed tick');
    assert(skipLogs(s.logs) === 4, 'load failure: failed load tick still logs the deferral');
    assert(s.towerCalls === 4, 'load failure: towers still fire on the failed load tick');

    tick(ctx, 104);
    assert(s.requires['main.world'] === 2, 'load failure: load is retried on the next tick');
    assert(s.worldRuns === 1, 'load failure: full loop runs after a successful retry');
}

testWidenedBootSkip();
testWindowIsBounded();
testLoadFailureRetries();

if (failed) {
    console.error(`boot-skip-widen-harness: ${failed} failure(s)`);
    process.exitCode = 1;
} else {
    console.log('boot-skip-widen-harness: all asserts passed');
}
