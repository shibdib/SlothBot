'use strict';
/**
 * Wallers retarget the rampart an armed hostile can hit (range 1 melee/work,
 * range 3 ranged) instead of sticking to another barrier. Empty in safe mode.
 *
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/waller-attack-override-harness.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WALLER = path.join(__dirname, '..', 'default', 'roles', 'role.waller.js');

let failed = 0;
function check(cond, msg) {
    if (cond) console.log('PASS ' + msg);
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function pos(x, y) {
    return {
        x, y,
        getRangeTo(t) {
            const p = t && t.pos ? t.pos : t;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        },
        isEqualTo(t) {
            const p = t && t.pos ? t.pos : t;
            return p && this.x === p.x && this.y === p.y;
        },
    };
}

function loadWaller(game) {
    const extraRampart = game._rampartAt || {};
    const sandbox = {
        console,
        module: {exports: {}},
        require: (name) => {
            if (name === 'tools.profiler') return {registerFN: (fn) => fn, registerClass() {}};
            if (name === 'spawnFlow') return {
                spawnEnergyState: () => 0,
                RCL8_BARRIER_FLOOR: 0,
                barrierHitsTarget: () => 0,
                barrierHitsFor: () => 0,
                nukeHitsAt: () => 0,
                nukeDefenseStatus: () => ({short: 0, eta: 0}),
                widestNukeGap: () => null,
                hasRampartPressure: () => false,
                lowestAdjusted: () => null,
                pickLowestRampart: () => null,
                HUNGRY_POOR_WALL_CHUNK: 0,
            };
            if (name === 'module.threatDecay') return {readThreat: () => 0};
            throw new Error('require not stubbed: ' + name);
        },
        Game: game,
        INTEL: {},
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_WALL: 'constructedWall',
        RAMPART_HITS_MAX: {},
        SAFE_RAMPART_HITS: 10000,
        ICONS: {},
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        WORK: 'work',
        TERRAIN_MASK_WALL: 1,
        RoomPosition: function (x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
            this.checkForObstacleStructure = () => !!(game._obstacles && game._obstacles[x + ',' + y]);
            this.checkForCreep = () => null;
            this.checkForRampart = () => extraRampart && extraRampart[x + ',' + y] || null;
            this.getDirectionTo = (t) => {
                const p = t && t.pos ? t.pos : t;
                const dx = Math.sign((p && p.x) - this.x);
                const dy = Math.sign((p && p.y) - this.y);
                if (dy < 0 && dx === 0) return 1;
                if (dy < 0 && dx > 0) return 2;
                if (dy === 0 && dx > 0) return 3;
                if (dy > 0 && dx > 0) return 4;
                if (dy > 0 && dx === 0) return 5;
                if (dy > 0 && dx < 0) return 6;
                if (dy === 0 && dx < 0) return 7;
                return 8;
            };
            this.isEqualTo = (t) => {
                const p = t && t.pos ? t.pos : t;
                return !!(p && this.x === p.x && this.y === p.y);
            };
            this.getRangeTo = (t) => {
                const p = t && t.pos ? t.pos : t;
                return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
            };
        },
    };
    vm.runInNewContext(fs.readFileSync(WALLER, 'utf8'), sandbox, {filename: WALLER});
    return sandbox.module.exports;
}

function makeRoom(extra) {
    return Object.assign({
        name: 'W1N1',
        memory: {},
        controller: {my: true, safeMode: 0},
        ramparts: [],
        hostileCreeps: [],
    }, extra || {});
}

function testRangedHitsRampart() {
    const game = {time: 100};
    const Waller = loadWaller(game);
    const hit = {id: 'r-hit', hits: 5000, pos: pos(10, 10)};
    const far = {id: 'r-far', hits: 100, pos: pos(40, 40)};
    const room = makeRoom({
        ramparts: [hit, far],
        hostileCreeps: [{
            pos: pos(12, 10),
            getActiveBodyparts: (p) => p === 'ranged_attack' ? 4 : 0,
        }],
    });
    const list = Waller.attackedRamparts(room);
    check(list.length === 1 && list[0].id === 'r-hit',
        'ranged hostile at range 2 lists the near rampart, not the far low one');
}

function testMeleeIgnoresRange3() {
    const game = {time: 101};
    const Waller = loadWaller(game);
    const near = {id: 'r-adj', hits: 8000, pos: pos(10, 10)};
    const three = {id: 'r-3', hits: 100, pos: pos(13, 10)};
    const room = makeRoom({
        ramparts: [near, three],
        hostileCreeps: [{
            pos: pos(10, 10),
            getActiveBodyparts: (p) => p === 'attack' ? 5 : 0,
        }],
    });
    const list = Waller.attackedRamparts(room);
    check(list.length === 1 && list[0].id === 'r-adj',
        'melee at the rampart tile lists only range-1, not a range-3 wall');
}

function testSafeModeEmpty() {
    const game = {time: 102};
    const Waller = loadWaller(game);
    const room = makeRoom({
        controller: {my: true, safeMode: 200},
        ramparts: [{id: 'r', hits: 1000, pos: pos(10, 10)}],
        hostileCreeps: [{
            pos: pos(10, 10),
            getActiveBodyparts: (p) => p === 'attack' ? 5 : 0,
        }],
    });
    check(Waller.attackedRamparts(room).length === 0, 'safe mode yields no attacked ramparts');
}

function testPressureMemory() {
    const game = {time: 103};
    const Waller = loadWaller(game);
    const press = {id: 'r-p', hits: 2000, pos: pos(20, 20)};
    const room = makeRoom({
        memory: {_rp: {'r-p': [1500, 103, 0]}},
        ramparts: [press],
        hostileCreeps: [],
    });
    const list = Waller.attackedRamparts(room);
    check(list.length === 1 && list[0].id === 'r-p',
        'a rampart with recent pressure hits is included');

    const stale = makeRoom({
        name: 'W2N2',
        memory: {_rp: {'r-p': [1500, 103 - 5000, 0]}},
        ramparts: [press],
        hostileCreeps: [],
    });
    check(Waller.attackedRamparts(stale).length === 0,
        'stale pressure older than PRESSURE_RECENT is ignored');
}

function testStorageRampartStandIsOffTheTile() {
    const game = {time: 104, _rampartAt: {'25,24': {id: 'cover'}}};
    const Waller = loadWaller(game);
    const target = {id: 'storage-ramp', pos: pos(26, 24)};
    const kiter = {
        pos: pos(28, 22),
        getActiveBodyparts: (p) => p === 'ranged_attack' ? 10 : 0,
    };
    const creep = {
        id: 'waller',
        pos: pos(24, 28),
        room: makeRoom({
            name: 'W0N1',
            hostileCreeps: [kiter],
            getTerrain: () => ({get: () => 0}),
        }),
    };
    creep.room.ramparts = [{id: 'cover', pos: pos(25, 24)}];
    const stand = Waller.pickRepairStand(creep, target);
    check(!!stand, 'pickRepairStand finds a tile in range 3');
    check(stand && !(stand.x === 26 && stand.y === 24), 'stand is not the occupied storage tile');
    check(stand && Math.max(Math.abs(stand.x - 26), Math.abs(stand.y - 24)) <= 3,
        'stand is within repair range 3 of the storage rampart');
    const standHot = stand && Math.max(Math.abs(stand.x - 28), Math.abs(stand.y - 22)) <= 3;
    check(!standHot, 'stand is outside the kiter\'s range 3, not the neighboring hot cover');
}

function testStorageRampartAboveSafeStillOverride() {
    const game = {time: 105};
    const Waller = loadWaller(game);
    const storage = {id: 'r-store', hits: 20000, hitsMax: 300000000, pos: pos(26, 24)};
    const far = {id: 'r-far', hits: 100, pos: pos(40, 40)};
    const room = makeRoom({
        ramparts: [storage, far],
        hostileCreeps: [{
            pos: pos(28, 22),
            getActiveBodyparts: (p) => p === 'ranged_attack' ? 10 : 0,
        }],
    });
    const list = Waller.attackedRamparts(room);
    check(list.some((r) => r.id === 'r-store'),
        'a 20k storage rampart in kiter range 3 is under fire even above SAFE_RAMPART_HITS');
    check(!list.some((r) => r.id === 'r-far'), 'a far low rampart is not listed');
}

function testRepairStepClosesOneTileThroughBunker() {
    const obstacles = {
        '25,25': 1, '26,24': 1, '27,24': 1, '24,26': 1,
        '25,27': 1, '26,27': 1, '23,27': 1, '23,28': 1, '25,28': 1,
    };
    const game = {time: 106, _obstacles: obstacles};
    const Waller = loadWaller(game);
    const target = {id: 'storage-ramp', pos: pos(26, 24)};
    const kiter = {
        pos: pos(28, 22),
        getActiveBodyparts: (p) => p === 'ranged_attack' ? 10 : 0,
    };
    const creep = {
        id: 'waller',
        pos: pos(24, 28),
        room: makeRoom({
            name: 'W0N1',
            hostileCreeps: [kiter],
            getTerrain: () => ({get: () => 0}),
        }),
    };
    const step = Waller.pickRepairStep(creep, target);
    check(!!step, 'pickRepairStep finds an adjacent tile when range is 4');
    check(step && Math.max(Math.abs(step.x - 24), Math.abs(step.y - 28)) === 1,
        'the step is adjacent to the waller, not a far-side bunker stand');
    check(step && Math.max(Math.abs(step.x - 26), Math.abs(step.y - 24)) <= 3,
        'one step puts the waller in repair range 3 of the storage rampart');
    check(step && Math.max(Math.abs(step.x - 28), Math.abs(step.y - 22)) > 3,
        'the step is outside the kiter\'s range 3');
}

function testContinueWallDoesNotPathOntoTarget() {
    const src = fs.readFileSync(WALLER, 'utf8');
    check(/pickRepairStand\(this\.creep, target\)/.test(src),
        'continueWall paths to a cover stand, not the storage tile');
    check(/pickRepairStep\(this\.creep, target\)/.test(src),
        'continueWall steps one tile into range 3 before PathFinder across the bunker');
    check(!/pickRepairCut/.test(src) && !/dismantle\(cut/.test(src),
        'continueWall does not dismantle own extensions (packed blob is a dojo layout bug)');
    check(/this\.creep\.pos\.getRangeTo\(target\) <= 3/.test(src),
        'continueWall repairs once already in range 3 and stops repathing');
}

function bunkerObstacles() {
    const keys = {};
    const add = (dx, dy) => { keys[(25 + dx) + ',' + (25 + dy)] = 1; };
    const spawn = [[-1, -1], [0, -1], [1, -1]];
    const core = [[5, 5], [0, 2], [-1, 0], [1, 0], [-1, 1], [1, 1], [0, 1]];
    const ext = [
        [5, 0], [-5, 0], [2, 0], [-2, 0],
        [3, 1], [4, 1], [-3, 1], [-4, 1],
        [2, 2], [3, 2], [5, 2], [-2, 2], [-3, 2], [-5, 2],
        [1, 3], [-1, 3], [4, 3], [-4, 3],
        [1, 4], [2, 4], [3, 4], [5, 4], [-1, 4], [-2, 4], [-3, 4], [-5, 4],
        [1, 5], [2, 5], [4, 5], [-1, 5], [-2, 5], [-4, 5],
        [3, -1], [4, -1], [-3, -1], [-4, -1],
        [2, -2], [3, -2], [5, -2], [-2, -2], [-3, -2], [-5, -2],
        [1, -3], [-1, -3], [4, -3], [-4, -3],
        [1, -4], [2, -4], [3, -4], [5, -4], [-1, -4], [-2, -4], [-3, -4], [-5, -4],
        [1, -5], [2, -5], [4, -5], [-1, -5], [-2, -5], [-4, -5],
    ];
    const tower = [[3, 0], [-3, 0], [5, 1], [-5, 1], [4, 2], [-4, 2]];
    for (let i = 0; i < spawn.length; i++) add(spawn[i][0], spawn[i][1]);
    for (let i = 0; i < core.length; i++) add(core[i][0], core[i][1]);
    for (let i = 0; i < ext.length; i++) add(ext[i][0], ext[i][1]);
    for (let i = 0; i < tower.length; i++) add(tower[i][0], tower[i][1]);
    keys['26,2'] = 1;
    return keys;
}

function testBunkerStampWallerStaysInRange() {
    const game = {time: 107, _obstacles: bunkerObstacles()};
    const Waller = loadWaller(game);
    const target = {id: 'storage-ramp', hits: 20000, pos: pos(26, 25)};
    const kiter = {
        pos: pos(28, 22),
        getActiveBodyparts: (p) => p === 'ranged_attack' ? 10 : 0,
    };
    const creepPos = pos(25, 28);
    creepPos.checkForObstacleStructure = () => false;
    creepPos.checkForCreep = () => null;
    const creep = {
        id: 'waller',
        pos: creepPos,
        room: makeRoom({
            name: 'W0N1',
            hostileCreeps: [kiter],
            ramparts: [target, {id: 'spawn-ramp', hits: 500000, pos: pos(25, 24)}],
            getTerrain: () => ({get: () => 0}),
        }),
    };
    const list = Waller.attackedRamparts(creep.room);
    check(list.some((r) => r.id === 'storage-ramp'),
        'bunker stamp: 20k storage rampart at (26,25) is under fire from (28,22)');
    const stand = Waller.pickRepairStand(creep, target);
    check(!!stand && stand.x === 25 && stand.y === 28,
        'bunker stamp: waller at (25,28) stands in place at repair range 3');
    check(Waller.pickRepairStep(creep, target) == null,
        'bunker stamp: already in range 3, no step into the factory');
}

function testJobManagerCallsOverrideFirst() {
    const src = fs.readFileSync(WALLER, 'utf8');
    const job = src.indexOf('jobManager() {');
    const override = src.indexOf('if (this.attackOverride()) return;', job);
    const sticky = src.indexOf('if (this.creep.memory.currentTarget)', job);
    check(job >= 0 && override > job && sticky > override,
        'jobManager runs attackOverride before the sticky currentTarget');
    check(/this\.continueWall\(false\);\s*return true;/.test(src),
        'attackOverride returns true after repair so the tick does not fall through');
    check(/score -= Math.max\(Math.abs\(cx - x\), Math.abs\(cy - y\)\)/.test(src),
        'repair stand subtracts distance from the waller');
    check(/creep\._repairStand/.test(src),
        'repair stand is cached on the waller until blocked or under fire');
}

testRangedHitsRampart();
testMeleeIgnoresRange3();
testSafeModeEmpty();
testPressureMemory();
testStorageRampartStandIsOffTheTile();
testStorageRampartAboveSafeStillOverride();
testRepairStepClosesOneTileThroughBunker();
testContinueWallDoesNotPathOntoTarget();
testBunkerStampWallerStaysInRange();
testJobManagerCallsOverrideFirst();

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('waller-attack-override-harness: all checks passed');
