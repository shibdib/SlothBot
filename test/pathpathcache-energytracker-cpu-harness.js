'use strict';
// Regression harness for bug-20261226-194842122-3 / ship-b797 rollback.
// Done-when: energyTracker.roomEventLog + pathPathCache.roomObstacleVersion
// in the same tick call room.getEventLog() only once per room.
// CPU regression: a stale load-time capture of a partial energyTracker
// exports object must not throw per room per tick, a require failure at
// load must not crash the module, and after resolution (or while the
// tracker is unavailable) the hot path must not re-require per room.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SOURCE = path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathPathCache.js');
const code = fs.readFileSync(SOURCE, 'utf8');
let roomSeq = 0;

function makeEnergyTracker(game) {
    let memoTick = -1;
    let memo = Object.create(null);
    return {
        roomEventLog(room) {
            if (memoTick !== game.time) { memoTick = game.time; memo = Object.create(null); }
            if (memo[room.name] !== undefined) return memo[room.name];
            const log = room.getEventLog();
            memo[room.name] = log;
            return log;
        },
    };
}

function makeRoom() {
    const room = {name: 'W1N1_' + (++roomSeq), structures: [], constructionSites: [], events: [], reads: 0};
    room.getEventLog = function () { room.reads++; return room.events; };
    return room;
}

function loadPathCache(game, energyTracker, trackerFactory) {
    global.Game = game;
    global.CACHE = {PATH_CACHE: {}, PATH_SUFFIX: Object.create(null)};
    global.OBSTACLE_OBJECT_TYPES = [];
    global.EVENT_OBJECT_DESTROYED = 2;
    const modules = {
        'tools.profiler': {registerFN: (fn) => fn},
        pathState: {STATE_STUCK: 3, notePath: () => {}},
        pathUtils: {getPathKey: () => 'k', reverseDirection: (d) => d, getShibMove: () => null},
        pathFormation: {
            directionBetween: () => 0,
            exitDirectionTo: () => 0,
            posAfterMove: (pos) => pos,
            onExitTile: () => false,
        },
    };
    const moduleObj = {exports: {}};
    const mockRequire = function (name) {
        if (name === 'module.energyTracker') {
            if (trackerFactory) return trackerFactory();
            return energyTracker;
        }
        if (!(name in modules)) throw new Error('unexpected require: ' + name);
        return modules[name];
    };
    new Function('module', 'exports', 'require', code)(moduleObj, moduleObj.exports, mockRequire);
    return moduleObj.exports;
}

function testSingleReadPerTickBothOrders() {
    const game = {time: 10, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    const pc = loadPathCache(game, tracker);
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 11;
    tracker.roomEventLog(room);
    assert.strictEqual(pc.roomObstacleVersion(room), 0);
    assert.strictEqual(room.reads, 1, 'tracker-first: one getEventLog read per tick');
    game.time = 12;
    assert.strictEqual(pc.roomObstacleVersion(room), 0);
    tracker.roomEventLog(room);
    assert.strictEqual(room.reads, 2, 'version-first: one getEventLog read per tick');
    game.time = 13;
    room.events = [{event: 2, data: {type: 'extension'}}];
    tracker.roomEventLog(room);
    assert.strictEqual(pc.roomObstacleVersion(room), 1, 'destroyed structure must bump');
    assert.strictEqual(room.reads, 3, 'destroyed check reuses the single per-tick read');
}

function testPartialTrackerAtLoadRecovers() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    let requires = 0;
    const pc = loadPathCache(game, null, () => { requires++; return requires === 1 ? {} : tracker; });
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    assert.strictEqual(pc.roomObstacleVersion(room), 0, 'partial tracker at load must not throw');
    assert.strictEqual(room.reads, 1, 'partial tracker: fallback/tracker reads once');
    game.time = 101;
    room.events = [{event: 2, data: {type: 'extension'}}];
    tracker.roomEventLog(room);
    assert.strictEqual(pc.roomObstacleVersion(room), 1, 'must recover once tracker resolves');
    assert.strictEqual(room.reads, 2, 'single read per tick after resolution');
}

function testRequireFailureAtLoadDoesNotCrash() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    let requires = 0;
    const pc = loadPathCache(game, null, () => {
        requires++;
        if (requires === 1) throw new Error('tracker not loaded yet');
        return tracker;
    });
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    assert.strictEqual(pc.roomObstacleVersion(room), 0, 'require failure at load must not throw');
    assert.strictEqual(room.reads, 1);
    game.time = 101;
    room.events = [{event: 2, data: {type: 'extension'}}];
    assert.strictEqual(pc.roomObstacleVersion(room), 1, 'must bump after tracker resolves');
    tracker.roomEventLog(room);
    assert.strictEqual(room.reads, 2, 'single read after resolution');
}

function testTrackerErrorSurfaces() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = {roomEventLog() { throw new Error('boom from tracker'); }};
    const pc = loadPathCache(game, tracker);
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    assert.throws(() => pc.roomObstacleVersion(room), /boom from tracker/,
        'tracker errors must surface, not be silently swallowed');
}

function testNoRequireInHotPathAfterLoadResolution() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    let requires = 0;
    const pc = loadPathCache(game, null, () => { requires++; return tracker; });
    const afterLoad = requires;
    assert.ok(afterLoad >= 1, 'tracker should be resolved at load when available');
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    pc.roomObstacleVersion(room);
    game.time = 101;
    pc.roomObstacleVersion(room);
    assert.strictEqual(requires, afterLoad, 'no require in hot path after load-time resolution');
}

function testUnavailableTrackerRetryThrottledPerTick() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    let requires = 0;
    const pc = loadPathCache(game, null, () => { requires++; return {}; });
    const rooms = [];
    for (let i = 0; i < 5; i++) rooms.push(makeRoom());
    rooms.forEach((r) => pc.roomObstacleVersion(r));
    const afterEstablish = requires;
    game.time = 100;
    rooms.forEach((r) => pc.roomObstacleVersion(r));
    assert.ok(requires - afterEstablish <= 1,
        'unavailable tracker: at most one require per tick, got ' + (requires - afterEstablish));
    assert.ok(rooms.every((r) => r.reads === 1), 'fallback reads each room once, no throw');
    game.time = 101;
    rooms.forEach((r) => pc.roomObstacleVersion(r));
    assert.ok(requires - afterEstablish <= 2,
        'unavailable tracker: retry throttled to once per tick, got ' + (requires - afterEstablish));
}

const tests = [
    testSingleReadPerTickBothOrders,
    testPartialTrackerAtLoadRecovers,
    testRequireFailureAtLoadDoesNotCrash,
    testTrackerErrorSurfaces,
    testNoRequireInHotPathAfterLoadResolution,
    testUnavailableTrackerRetryThrottledPerTick,
];

let failed = 0;
for (const t of tests) {
    try {
        t();
        console.log('PASS ' + t.name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ': ' + ((e && e.stack) || e));
    }
}
if (failed) process.exit(1);
console.log('PASS all ' + tests.length + ' pathpathcache-energytracker-cpu tests');
