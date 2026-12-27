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

function loadPathCache(game, energyTracker) {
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

const tests = [
    testSingleReadTrackerFirst,
    testSingleReadVersionFirst,
    testDestroyedStructureStillBumps,
    testDestroyedCreepDoesNotBump,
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
