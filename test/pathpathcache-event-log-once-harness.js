'use strict';

// Regression: roomEventLog and roomObstacleVersion must read room.getEventLog()
// at most once per room per tick, in either call order.
// Run: node test\pathpathcache-event-log-once-harness.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathPathCache.js');

// Stands in for energyTracker.roomEventLog: one getEventLog() read per room per tick.
function makeEnergyTracker(game) {
    const memo = Object.create(null);
    return {
        roomEventLog(room) {
            const key = room.name + '@' + game.time;
            if (!(key in memo)) memo[key] = room.getEventLog();
            return memo[key];
        },
    };
}

function makeRoom() {
    const room = {name: 'W1N1', structures: [], constructionSites: [], events: [], reads: 0};
    room.getEventLog = function () {
        room.reads++;
        return room.events;
    };
    return room;
}

function loadPathCache(game, energyTracker, trackerFactory) {
    const modules = {
        'tools.profiler': {registerFN: (fn) => fn},
        pathState: {STATE_STUCK: 3, notePath: () => {}},
        pathUtils: {
            getPathKey: (a, b, w) => a.x + ',' + a.y + ',' + a.roomName + '_' + b.x + ',' + b.y + ',' + b.roomName + '_' + w,
            reverseDirection: (d) => d,
            getShibMove: () => null,
        },
        pathFormation: {
            directionBetween: () => null,
            exitDirectionTo: () => null,
            posAfterMove: () => null,
            onExitTile: () => false,
        },
        'module.energyTracker': energyTracker,
    };
    const module = {exports: {}};
    const sandbox = {
        module,
        exports: module.exports,
        require(name) {
            if (name === 'module.energyTracker' && trackerFactory) return trackerFactory();
            if (!(name in modules)) throw new Error('unexpected require: ' + name);
            return modules[name];
        },
        console,
        Game: game,
        CACHE: {PATH_CACHE: {}, PATH_SUFFIX: Object.create(null)},
        OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'wall'],
        EVENT_OBJECT_DESTROYED: 2,
        PATHING_DEBUG: false,
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, {filename: SRC});
    return module.exports;
}

// Prime the obstacle record on an earlier tick so the next tick reads the log.
function primedSetup(order) {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    const pc = loadPathCache(game, tracker);
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    return {game, tracker, pc, room};
}

function testSingleReadTrackerFirst() {
    const {tracker, pc, room} = primedSetup();
    tracker.roomEventLog(room);
    pc.roomObstacleVersion(room);
    assert.strictEqual(room.reads, 1, 'tracker-first: getEventLog must run once per tick');
}

function testSingleReadVersionFirst() {
    const {tracker, pc, room} = primedSetup();
    pc.roomObstacleVersion(room);
    tracker.roomEventLog(room);
    assert.strictEqual(room.reads, 1, 'version-first: getEventLog must run once per tick');
}

function testDestroyedStructureStillBumps() {
    const {pc, room} = primedSetup();
    room.events = [{event: 2, data: {type: 'extension'}}];
    const v = pc.roomObstacleVersion(room);
    assert.strictEqual(v, 1, 'a destroyed structure must bump the obstacle version');
}

function testDestroyedCreepDoesNotBump() {
    const {pc, room} = primedSetup();
    room.events = [{event: 2, data: {type: 'creep'}}];
    const v = pc.roomObstacleVersion(room);
    assert.strictEqual(v, 0, 'a destroyed creep must not bump the obstacle version');
}

function testPartialTrackerAtLoadRecoversLazily() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    let trackerRequires = 0;
    const pc = loadPathCache(game, tracker, () => {
        trackerRequires++;
        return trackerRequires === 1 ? {} : tracker;
    });
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    assert.strictEqual(pc.roomObstacleVersion(room), 0, 'partial tracker: version must not throw');
    assert.strictEqual(room.reads, 1, 'partial tracker: fallback reads the log once');
    game.time = 101;
    room.events = [{event: 2, data: {type: 'extension'}}];
    tracker.roomEventLog(room);
    assert.strictEqual(pc.roomObstacleVersion(room), 1, 'partial tracker: destroyed structure must bump once tracker resolves');
    assert.strictEqual(room.reads, 2, 'partial tracker: single read per tick after resolution (tracker-first)');
    game.time = 102;
    room.events = [{event: 2, data: {type: 'creep'}}];
    assert.strictEqual(pc.roomObstacleVersion(room), 1, 'partial tracker: destroyed creep must not bump');
    tracker.roomEventLog(room);
    assert.strictEqual(room.reads, 3, 'partial tracker: single read per tick after resolution (version-first)');
}

function testTrackerRequireFailureAtLoadDoesNotCrashModule() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    let trackerRequires = 0;
    const pc = loadPathCache(game, tracker, () => {
        trackerRequires++;
        if (trackerRequires === 1) throw new Error('tracker not loaded yet');
        return tracker;
    });
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    assert.strictEqual(pc.roomObstacleVersion(room), 0, 'tracker require failure: must not throw');
    assert.strictEqual(room.reads, 1, 'tracker require failure: fallback reads once');
    game.time = 101;
    room.events = [{event: 2, data: {type: 'extension'}}];
    assert.strictEqual(pc.roomObstacleVersion(room), 1, 'tracker require failure: bump after tracker resolves');
    tracker.roomEventLog(room);
    assert.strictEqual(room.reads, 2, 'tracker require failure: single read after resolution');
}

function testTrackerErrorSurfaces() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = {
        roomEventLog(room) {
            throw new Error('boom from tracker');
        },
    };
    const pc = loadPathCache(game, tracker);
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    assert.throws(() => pc.roomObstacleVersion(room), /boom from tracker/,
        'tracker errors must surface, not be silently swallowed');
}

function testNoRequireInHotPathAfterResolution() {
    const game = {time: 99, cpu: {getUsed: () => 0}};
    const tracker = makeEnergyTracker(game);
    let trackerRequires = 0;
    const pc = loadPathCache(game, tracker, () => {
        trackerRequires++;
        return tracker;
    });
    const room = makeRoom();
    pc.roomObstacleVersion(room);
    game.time = 100;
    pc.roomObstacleVersion(room);
    const afterFirstRead = trackerRequires;
    assert.ok(afterFirstRead >= 1, 'tracker should be resolved on first event-log read');
    game.time = 101;
    pc.roomObstacleVersion(room);
    game.time = 102;
    pc.roomObstacleVersion(room);
    assert.strictEqual(trackerRequires, afterFirstRead,
        'no per-call require in the hot path after the tracker is resolved');
}

const tests = [
    testSingleReadTrackerFirst,
    testSingleReadVersionFirst,
    testDestroyedStructureStillBumps,
    testDestroyedCreepDoesNotBump,
    testPartialTrackerAtLoadRecoversLazily,
    testTrackerRequireFailureAtLoadDoesNotCrashModule,
    testTrackerErrorSurfaces,
    testNoRequireInHotPathAfterResolution,
];

let failed = 0;
for (const t of tests) {
    try {
        t();
        console.log('PASS ' + t.name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + t.name + ': ' + e.message);
    }
}

if (failed) {
    console.log(failed + ' test(s) failed');
    process.exit(1);
}
console.log('all ' + tests.length + ' tests passed');
