'use strict';
/*
 * Behavioral harness: module.roomPlanner facade.
 * Loads the real default/modules/roomPlanner/module.roomPlanner.js.
 *  - buildRoom with no visible owned rooms returns an orchestrator report for
 *    this tick and selects no room
 *  - buildRoom with one owned RCL1 room that has no hub picks that room for
 *    hub bootstrap
 *  - an orchestrator failure is contained: buildRoom returns a skipped
 *    orchestrator_error report and records it in Memory instead of throwing
 *  - pausePlanner / resumePlanner flip the empire planner between paused
 *    (shadow) and live
 * Run: node -r ./test/screeps-resolve.js test/room-planner-harness.js
 */

const assert = require('assert');
const path = require('path');

function ScreepsStub() {}
for (const n of ['RawMemory', 'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke',
    'OwnedStructure', 'PowerCreep', 'Resource', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'Tombstone', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad', 'StructureSpawn',
    'StructureStorage', 'StructureTerminal', 'StructureTower', 'StructureWall']) {
    if (global[n] == null) global[n] = ScreepsStub;
}
global.PathFinder = global.PathFinder || {CostMatrix: ScreepsStub, search() { return {path: [], ops: 0}; }};
if (typeof global.Room !== 'function') global.Room = function Room() {};
if (!global.Room.Terrain) global.Room.Terrain = ScreepsStub;
global.RoomPosition = global.RoomPosition && global.RoomPosition.prototype && global.RoomPosition.prototype.getRangeTo
    ? global.RoomPosition
    : function RoomPosition(x, y, r) { this.x = x; this.y = y; this.roomName = r; };
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};
global.Memory = {};
global.Game = {time: 1000, rooms: {}, creeps: {}, flags: {}, cpu: {getUsed: () => 0, limit: 20, bucket: 10000},
    map: {getRoomTerrain: () => ({get: () => 0}), describeExits: () => ({})}};

const planner = require(path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'module.roomPlanner.js'));

let failed = 0;
let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.stack || e));
    }
}

test('buildRoom with no owned rooms reports this tick and selects no room', () => {
    Game.time = 2000;
    Game.rooms = {};
    const report = planner.buildRoom();
    assert.ok(report && typeof report === 'object', 'returns a report');
    assert.strictEqual(report.tick, 2000);
    assert.strictEqual(report.orchestrator, true);
    assert.ok(!report.room, 'no room selected, got ' + report.room);
    assert.notStrictEqual(report.skipReason, 'orchestrator_error', 'no orchestrator error');
});

test('buildRoom picks an owned room without a hub for hub bootstrap', () => {
    Game.time = 2001;
    const room = {
        name: 'W1N1',
        controller: {my: true, level: 1, pos: {x: 25, y: 25, roomName: 'W1N1'}},
        memory: {},
        find: () => [],
        lookForAt: () => [],
        getTerrain: () => ({get: () => 0}),
        createConstructionSite: () => 0,
    };
    Game.rooms = {W1N1: room};
    const report = planner.buildRoom();
    assert.ok(report && typeof report === 'object', 'returns a report');
    assert.notStrictEqual(report.skipReason, 'orchestrator_error', 'no orchestrator error: ' + (report && report.error));
    assert.strictEqual(report.room, 'W1N1', 'selected the owned room, report=' + JSON.stringify({room: report.room, queue: report.queue, skipped: report.skipped, skipReason: report.skipReason, ownedCount: report.ownedCount}));
    assert.strictEqual(report.bootstrap, 'hub_bootstrap', 'hub bootstrap queue, got ' + report.bootstrap + ' / ' + report.queue);
});

test('an orchestrator failure is contained and recorded instead of thrown', () => {
    const orch = planner.orchestrator;
    const saved = orch.buildRoom;
    orch.buildRoom = () => { throw new Error('boom-planner'); };
    try {
        Game.time = 2002;
        let report;
        assert.doesNotThrow(() => { report = planner.buildRoom(); });
        assert.strictEqual(report.skipped, true);
        assert.strictEqual(report.skipReason, 'orchestrator_error');
        assert.strictEqual(report.error, 'boom-planner');
        assert.ok(Memory._plannerOrchestratorError, 'error recorded in Memory');
        assert.strictEqual(Memory._plannerOrchestratorError.error, 'boom-planner');
        assert.strictEqual(Memory._plannerOrchestratorError.tick, 2002);
    } finally {
        orch.buildRoom = saved;
    }
});

test('pausePlanner puts the empire planner in shadow and resumePlanner restores live planning', () => {
    planner.resumePlanner();
    assert.strictEqual(planner.isPlannerShadow(), false, 'live after resume');
    planner.pausePlanner();
    assert.strictEqual(planner.isPlannerShadow(), true, 'shadow while paused');
    planner.resumePlanner();
    assert.strictEqual(planner.isPlannerShadow(), false, 'live again after resume');
});

if (failed) {
    console.log(failed + ' failed');
    process.exitCode = 1;
} else {
    console.log('all ' + passed + ' room planner checks passed');
}
