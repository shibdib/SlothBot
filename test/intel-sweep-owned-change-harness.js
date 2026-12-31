'use strict';
/*
 * MY_ROOMS rebuild on visibility change must not walk every INTEL key.
 * Sweep only when the owned-room set actually changes.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/intel-sweep-owned-change-harness.js
 */
require('./screeps-globals');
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

assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 50, 'full Screeps constants are preloaded');

const MAIN_PATH = path.join(__dirname, '..', 'default', 'main.js');
const MAIN_SRC = fs.readFileSync(MAIN_PATH, 'utf8');

function loadMain() {
    const state = {
        logs: [],
        worldRuns: 0,
        purges: [],
        intelWalks: 0,
        intelReady: false,
        requires: Object.create(null),
    };
    const owned = {
        name: 'W1N1',
        controller: {my: true, level: 8},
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
            init() {},
            retrieveIntel() { return true; },
            intelLoaded() { return state.intelReady; },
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
        'module.towerController': {towerController() {}},
    };
    const intelTarget = Object.create(null);
    const INTEL = new Proxy(intelTarget, {
        ownKeys(target) {
            state.intelWalks++;
            return Reflect.ownKeys(target);
        },
        get(target, prop, recv) {
            return Reflect.get(target, prop, recv);
        },
    });
    const sandbox = {
        console: {log() {}, error() {}},
        Game: {
            time: 100,
            cpu: {getUsed: () => 1, limit: 20, tickLimit: 500, bucket: 9000},
            rooms: {W1N1: owned},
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
        INTEL,
        MY_USERNAME: 'tester',
        BUCKET_MAX: 10000,
        PROFILER_ENABLED: false,
        PIXEL_FARM: false,
        GENERATE_PIXELS: false,
        populateLOANlist() {},
        purgeIntel(roomName) { state.purges.push(roomName); },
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
    return {state, game: sandbox.Game, loop: sandbox.module.exports.loop, exports: sandbox.module.exports, intelTarget, sandbox};
}

function tick(ctx, t) {
    ctx.game.time = t;
    ctx.loop();
}

function bootToLoop(ctx) {
    for (let t = 100; t <= 104; t++) tick(ctx, t);
    assert(ctx.state.worldRuns >= 1, 'full loop is running after boot');
}

const ctx = loadMain();
assert(typeof ctx.exports.ownedMembershipChanged === 'function', 'ownedMembershipChanged is exported');
assert(typeof ctx.exports.sweepIntelForLostOwnedRooms === 'function', 'sweepIntelForLostOwnedRooms is exported');

const prev = new Set(['W1N1', 'W2N2']);
assert(ctx.exports.ownedMembershipChanged(prev, ['W1N1', 'W2N2']) === false, 'same owned list is unchanged');
assert(ctx.exports.ownedMembershipChanged(prev, ['W1N1', 'W3N3']) === true, 'replaced room is a change');
assert(ctx.exports.ownedMembershipChanged(prev, ['W1N1']) === true, 'lost room is a change');
assert(ctx.exports.ownedMembershipChanged(null, ['W1N1']) === true, 'first observation is a change');

bootToLoop(ctx);

for (let i = 0; i < 400; i++) {
    ctx.intelTarget['E' + i + 'N1'] = {owner: 'tester', sources: 2};
}
for (let i = 0; i < 400; i++) {
    ctx.intelTarget['W' + i + 'S1'] = {owner: 'other', sources: 1};
}
ctx.intelTarget.W1N1 = {owner: 'tester', sources: 2};
ctx.intelTarget.W9N9 = {owner: 'tester', sources: 2};

ctx.state.intelWalks = 0;
ctx.state.purges.length = 0;
ctx.game.rooms.E0N1 = {name: 'E0N1', controller: {my: false, level: 0}};
tick(ctx, 105);
assert(ctx.state.intelWalks === 0, 'visibility-only change does not walk INTEL while unloaded, walks=' + ctx.state.intelWalks);
assert(ctx.state.purges.length === 0, 'visibility-only change does not purge INTEL while unloaded');

ctx.state.intelWalks = 0;
ctx.state.purges.length = 0;
tick(ctx, 106);
assert(ctx.state.intelWalks === 0, 'stable visibility does not walk INTEL while unloaded');
assert(ctx.state.purges.length === 0, 'stable visibility does not purge INTEL while unloaded');

ctx.state.intelReady = true;
ctx.state.intelWalks = 0;
ctx.state.purges.length = 0;
tick(ctx, 107);
assert(ctx.state.intelWalks >= 1, 'pending owned sweep runs after retrieveIntel loads, walks=' + ctx.state.intelWalks);
assert(ctx.state.purges.indexOf('W9N9') !== -1, 'loaded INTEL purges rooms we no longer own');
assert(ctx.state.purges.indexOf('W1N1') === -1, 'current owned rooms are not purged after load');

ctx.game.rooms.W2N2 = {name: 'W2N2', controller: {my: true, level: 7}, towers: [{}]};
ctx.state.intelWalks = 0;
ctx.state.purges.length = 0;
tick(ctx, 108);
assert(ctx.state.intelWalks >= 1, 'a new owned room walks INTEL once');
assert(ctx.state.purges.length > 0, 'a new owned room purges intel for rooms we no longer own');
assert(ctx.state.purges.indexOf('W1N1') === -1, 'current owned rooms are not purged');
assert(ctx.state.purges.indexOf('W2N2') === -1, 'the new owned room is not purged');

if (failed) {
    console.error('intel-sweep-owned-change-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('intel-sweep-owned-change-harness: PASS');
process.exit(0);
