'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Full standard Screeps constants (no hand-written partial list). This also
// fills the vm contexts created below.
require(path.join(__dirname, 'screeps-globals.js'));

// Real pathUtils (no top-level requires), so new exports are never missing
// from the mock. Only the counting/behavior overrides below replace it.
const realPathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

const PATH_MOVE_FILE = path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js');
const VALID_ROOM_RE = /^([WE]\d+[NS]\d+|sim)$/;

class StrictRoomPosition {
    constructor(x, y, roomName) {
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 49 || y < 0 || y > 49
            || typeof roomName !== 'string' || !VALID_ROOM_RE.test(roomName)) {
            throw new TypeError(`Invalid RoomPosition ${x},${y},${roomName}`);
        }
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isNearTo(other) {
        const o = other && other.pos ? other.pos : other;
        return !!o && this.roomName === o.roomName
            && Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y)) <= 1;
    }
    getDirectionTo(other) {
        const o = other && other.pos ? other.pos : other;
        if (!o || this.roomName !== o.roomName) return 0;
        const dx = Math.sign(o.x - this.x);
        const dy = Math.sign(o.y - this.y);
        if (dx === 1 && dy === 0) return 3;
        if (dx === -1 && dy === 0) return 7;
        return 3;
    }
    checkForBarrierStructure() { return null; }
}

class FakeCreep {
    constructor(name, x, y, roomName, memory = {}) {
        this.name = name;
        this.id = name;
        this.my = true;
        this.spawning = false;
        this.fatigue = 0;
        this.ticksToLive = 1500;
        this.pos = new StrictRoomPosition(x, y, roomName);
        this.room = {name: roomName, controller: null, hostileCreeps: [], portals: []};
        this.memory = memory;
        this.moves = [];
    }
    getActiveBodyparts() { return 1; }
    hasActiveBodyparts(type) { return type === 'move' || (this._claim && type === 'claim'); }
    idleFor() {}
    move(dir) {
        this.moves.push(dir);
        return 0;
    }
}

function loadEnv() {
    const counts = {weight: 0, portal: 0, hop: 0, findRoute: 0, search: 0};
    const shibStore = Object.create(null);

    const sandbox = {
        module: {exports: {}},
        exports: {},
        console,
        Object,
        Array,
        Number,
        Math,
        Set,
        JSON,
        Error,
        TypeError,
        parseInt,
        // Screeps constants (OK, MOVE, RIGHT, ...) are filled in by the
        // screeps-globals preload when this sandbox is evaluated.
        MY_USERNAME: 'me',
        MY_ROOMS: [],
        COMBAT_ROLES: [],
        FRIENDLIES: [],
        FRIENDLIES_SET: new Set(),
        ICONS: {},
        INTEL: {},
        Memory: {},
        RoomPosition: StrictRoomPosition,
        Creep: FakeCreep,
        log: {a() {}, d() {}},
        Game: {
            time: 100,
            rooms: {},
            creeps: {},
            map: {
                getRoomLinearDistance() { return 1; },
                getRoomTerrain() { return {get() { return 0; }}; },
            },
        },
        pfSearch() {
            counts.search++;
            return {
                path: [
                    new StrictRoomPosition(26, 25, 'W1N1'),
                    new StrictRoomPosition(27, 25, 'W1N1'),
                    new StrictRoomPosition(28, 25, 'W1N1'),
                    new StrictRoomPosition(29, 25, 'W1N1'),
                ],
                incomplete: false,
                ops: 5,
                cost: 5,
            };
        },
    };
    sandbox.global = sandbox;

    const mocks = {
        'tools.profiler': {registerFN: (fn) => fn},
        pathState: {
            DEFAULT_MAXOPS: 1500,
            MAZE_MAXOPS: 12000,
            STATE_REPATH: 4,
            notePath() {},
            pathFlagOn() { return false; },
        },
        pathUtils: {
            ...realPathUtils,
            normalizePos(p) {
                if (!p) return null;
                const pos = p.pos || p;
                return new StrictRoomPosition(pos.x, pos.y, pos.roomName);
            },
            clearTrailerTowState() {},
            tryPullSwapThrough() { return false; },
            isPullSwapBlocker() { return false; },
            isImmobileBlocker() { return false; },
            isParkedWorkTile() { return false; },
            getShibMove(c) { return shibStore[c.name] || null; },
            setShibMove(c, v) { shibStore[c.name] = v; return v; },
            ensureShibMove(c) { return shibStore[c.name] || (shibStore[c.name] = {}); },
            clearShibMove(c) { delete shibStore[c.name]; },
            roomNeedsMazeOps() { return false; },
            mazeOpsCapForSearch(opts, base) { return base; },
            getMoveWeight(c, opts) { counts.weight++; opts._moveWeight = 1; },
            inRangeSameRoom(a, b, r) {
                return !!a && !!b && a.roomName === b.roomName
                    && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (r ?? 1);
            },
        },
        pathTow: {requestTow() { return false; }, needsTow() { return false; }},
        pathRoute: {
            findRoute(from, to) {
                counts.findRoute++;
                return [from, to];
            },
            findSectorCenterRoute(from, to) { return [from, to]; },
            greedyExitRooms(from, to) { return [from, to]; },
            deleteRoute() {},
            estimateClaimRouteTicks(hops) { return hops * 35 + 50; },
            exitHopTarget(fromRoom, nextRoom) {
                counts.hop++;
                const pos = new StrictRoomPosition(49, 25, fromRoom);
                return {pos, goals: [{pos, range: 0}], exitDir: 3, nextRoom};
            },
            onExitToward(pos, dir) { return dir === 3 && pos.x === 49; },
            attachStagingAvoid() {},
            attachRemoteDenialAvoid() {},
            filterAvoidedRooms(rooms) { return rooms; },
            applySameRoomDetour(_o, _t, result) { return result; },
            allowSameRoomDetour() { return false; },
            sameRoomDetourRooms(r) { return [r]; },
            sameRoomSearchNeedsDetour() { return false; },
            SAME_ROOM_DETOUR_OPS: 4000,
            considerPortalShortcut() { counts.portal++; return null; },
        },
        pathFormation: {
            isSquadCreep() { return false; },
            wouldEnterDest() { return false; },
            posAfterMove(pos, dir) {
                return dir === 3 && pos.x === 49 ? new StrictRoomPosition(0, pos.y, 'W2N1') : pos;
            },
            stepInlandOffExit() { return false; },
            onExitTile(pos) { return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49; },
        },
        pathPathCache: {
            getPath() { return null; },
            cachePath() {},
            serializePath() { return '33333'; },
        },
        pathMatrix: {
            getMatrix() { return false; },
            skAdviseStep() { return null; },
            skStepOut() {},
            roomIsSkName() { return false; },
        },
        pathTraffic: {
            creepWinsTraffic() { return false; },
            findOccupyingCreep() { return null; },
            findYieldDirection() { return 0; },
            yieldOccupant() { return false; },
            isBumperCandidate() { return false; },
            isHomeRoomYieldingSquad() { return false; },
            isIdleWaiting() { return false; },
            markMoveBlocked() {},
            tryTrafficSwap() { return false; },
            tryIdleSwap() { return false; },
            tryStepAround() { return false; },
            occupantIsLeaving() { return false; },
            occupantWantsPos() { return false; },
            vacatePos() { return false; },
            isVacateProtected() { return false; },
            workAnchor() { return null; },
        },
    };

    // The stub must expose every real pathUtils export (including
    // mazeOpsCapForSearch), so exports added later are never missing.
    assert.strictEqual(mocks.pathUtils.mazeOpsCapForSearch, realPathUtils.mazeOpsCapForSearch,
        'pathUtils stub uses the real mazeOpsCapForSearch');
    assert.strictEqual(typeof mocks.pathUtils.mazeOpsCapForSearch, 'function',
        'pathUtils stub exposes mazeOpsCapForSearch as a function');
    assert.strictEqual(mocks.pathUtils.HOP_MAXOPS, realPathUtils.HOP_MAXOPS,
        'pathUtils stub uses the real HOP_MAXOPS');
    assert.strictEqual(mocks.pathUtils.ECON_MAZE_MAXOPS, realPathUtils.ECON_MAZE_MAXOPS,
        'pathUtils stub uses the real ECON_MAZE_MAXOPS');
    for (const key of Object.keys(realPathUtils)) {
        assert.ok(key in mocks.pathUtils, 'pathUtils stub is missing real export ' + key);
    }

    sandbox.require = (name) => {
        if (!(name in mocks)) throw new Error('Unexpected require: ' + name);
        return mocks[name];
    };

    vm.runInNewContext(fs.readFileSync(PATH_MOVE_FILE, 'utf8'), sandbox, {filename: PATH_MOVE_FILE});
    assert.strictEqual(sandbox.MOVE, 'move', 'sandbox has the full Screeps constants (MOVE)');
    assert.strictEqual(sandbox.RIGHT, 3, 'sandbox has the full Screeps constants (RIGHT)');
    assert.strictEqual(sandbox.ERR_TIRED, -11, 'sandbox has the full Screeps constants (ERR_TIRED)');
    return {mod: sandbox.module.exports, sandbox, counts, shibStore};
}

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log('PASS ' + name);
}

test('second tick reuses plan without weight/portal/hop recompute; triggers recompute on room/dest/stuck and steps exit', () => {
    const {mod, sandbox, counts, shibStore} = loadEnv();
    const creep = new FakeCreep('hauler1', 25, 25, 'W1N1', {role: 'remoteHauler'});
    const dest = new StrictRoomPosition(25, 25, 'W2N1');
    sandbox.Game.creeps[creep.name] = creep;
    sandbox.Game.rooms.W1N1 = creep.room;

    // Tick 1: computes weight, portal, hop
    mod.shibMove(creep, dest, {range: 1});
    assert.strictEqual(counts.weight, 1);
    assert.strictEqual(counts.portal, 1);
    assert.strictEqual(counts.hop, 1);
    const initialPath = shibStore[creep.name].path;
    assert.ok(initialPath && initialPath.length > 0);

    // Tick 2: live path, moved one tile -> no recompute
    sandbox.Game.time++;
    creep.pos = new StrictRoomPosition(26, 25, 'W1N1');
    mod.shibMove(creep, dest, {range: 1});
    assert.strictEqual(counts.weight, 1);
    assert.strictEqual(counts.portal, 1);
    assert.strictEqual(counts.hop, 1);
    assert.strictEqual(creep.moves[creep.moves.length - 1], 3);

    // Stuck (pathPosTime >= 2) -> recomputes
    sandbox.Game.time++;
    shibStore[creep.name].pathPosTime = 2;
    mod.shibMove(creep, dest, {range: 1});
    assert.strictEqual(counts.weight, 2);
    assert.strictEqual(counts.portal, 2);
    assert.strictEqual(counts.hop, 2);

    // Destination change -> recomputes and re-resolves route
    sandbox.Game.time++;
    const dest2 = new StrictRoomPosition(20, 20, 'W2N1');
    mod.shibMove(creep, dest2, {range: 1});
    assert.strictEqual(counts.weight, 3);
    assert.strictEqual(counts.portal, 3);
    assert.strictEqual(counts.hop, 3);
    assert.ok(counts.findRoute >= 2);

    // Room change -> recomputes
    sandbox.Game.time++;
    creep.pos = new StrictRoomPosition(1, 25, 'W2N1');
    creep.room = {name: 'W2N1', controller: null, hostileCreeps: [], portals: []};
    sandbox.Game.rooms.W2N1 = creep.room;
    mod.shibMove(creep, new StrictRoomPosition(25, 25, 'W3N1'), {range: 1});
    assert.strictEqual(counts.weight, 4);
    assert.strictEqual(counts.portal, 4);
    assert.strictEqual(counts.hop, 4);

    // Exit tile still steps across on a reused plan
    sandbox.Game.time++;
    creep.pos = new StrictRoomPosition(49, 25, 'W2N1');
    shibStore[creep.name].pathPosTime = 0;
    shibStore[creep.name].path = '333';
    const wBefore = counts.weight, pBefore = counts.portal, hBefore = counts.hop;
    mod.shibMove(creep, new StrictRoomPosition(25, 25, 'W3N1'), {range: 1});
    assert.strictEqual(counts.weight, wBefore);
    assert.strictEqual(counts.portal, pBefore);
    assert.strictEqual(counts.hop, hBefore);
    assert.strictEqual(creep.moves[creep.moves.length - 1], 3);
    assert.strictEqual(sandbox._shibPlan[creep.name], undefined);
});

test('throwing RoomPosition during plan replay does not pollute caller options', () => {
    const {mod, sandbox, counts, shibStore} = loadEnv();
    const creep = new FakeCreep('hauler2', 25, 25, 'W1N1', {role: 'remoteHauler'});
    const dest = new StrictRoomPosition(25, 25, 'W2N1');
    sandbox.Game.creeps[creep.name] = creep;
    sandbox.Game.rooms.W1N1 = creep.room;

    mod.shibMove(creep, dest, {range: 1});
    assert.ok(sandbox._shibPlan[creep.name]);

    // Inject a syntactically non-empty room name that StrictRoomPosition rejects
    // and distinct stale options that must not leak onto tick 2's options object.
    sandbox._shibPlan[creep.name].heading = {x: 49, y: 25, roomName: 'BAD_ROOM'};
    sandbox._shibPlan[creep.name].opts.sentinelStale = 'LEAKED';
    sandbox._shibPlan[creep.name].opts.hopExitDir = 7;

    sandbox.Game.time++;
    creep.pos = new StrictRoomPosition(26, 25, 'W1N1');
    shibStore[creep.name].pathPosTime = 0;
    const opts = {range: 1};
    mod.shibMove(creep, dest, opts);

    assert.strictEqual(opts.sentinelStale, undefined);
    assert.notStrictEqual(opts.hopExitDir, 7);
    assert.strictEqual(counts.weight, 2);
    assert.strictEqual(counts.hop, 2);
});

test('NaN plan coordinates are dropped cleanly and transient options are never replayed', () => {
    const {mod, sandbox, counts, shibStore} = loadEnv();
    const creep = new FakeCreep('hauler3', 25, 25, 'W1N1', {role: 'remoteHauler'});
    const dest = new StrictRoomPosition(25, 25, 'W2N1');
    sandbox.Game.creeps[creep.name] = creep;
    sandbox.Game.rooms.W1N1 = creep.room;

    const firstOpts = {range: 1, _forcedRepath: true, _prevPath: '333', _sameRoomDetourPending: 99};
    mod.shibMove(creep, dest, firstOpts);
    const stored = sandbox._shibPlan[creep.name];
    assert.ok(stored);
    assert.strictEqual('_forcedRepath' in stored.opts, false);
    assert.strictEqual('_prevPath' in stored.opts, false);
    assert.strictEqual('_sameRoomDetourPending' in stored.opts, false);

    // Tick 2 with explicit ignoreCreeps:false must not reuse tick 1's plan or overwrite it
    sandbox.Game.time++;
    creep.pos = new StrictRoomPosition(26, 25, 'W1N1');
    const overrideOpts = {range: 1, ignoreCreeps: false};
    mod.shibMove(creep, dest, overrideOpts);
    assert.strictEqual(overrideOpts.ignoreCreeps, false);
    assert.strictEqual(counts.hop, 2);

    // Inject NaN coordinate: must be dropped cleanly and recompute without throwing
    sandbox._shibPlan[creep.name].heading = {x: NaN, y: 25, roomName: 'W1N1'};
    sandbox.Game.time++;
    creep.pos = new StrictRoomPosition(27, 25, 'W1N1');
    shibStore[creep.name].pathPosTime = 0;
    mod.shibMove(creep, dest, {range: 1, ignoreCreeps: false});
    assert.strictEqual(counts.hop, 3);
    assert.ok(Number.isInteger(sandbox._shibPlan[creep.name].heading.x));
});

test('applyClaimRouting abort clears plan record along with path state', () => {
    const {mod, sandbox, shibStore} = loadEnv();
    const creep = new FakeCreep('claimer1', 25, 25, 'W1N1', {role: 'claimer', destination: 'W2N1'});
    creep._claim = true;
    creep.ticksToLive = 10; // below estimateClaimRouteTicks(1) = 85
    const dest = new StrictRoomPosition(25, 25, 'W2N1');
    sandbox.Game.creeps[creep.name] = creep;
    sandbox.Game.rooms.W1N1 = creep.room;

    // Seed a live path and plan record
    shibStore[creep.name] = {path: '333', route: ['W1N1', 'W2N1'], pathPosTime: 0};
    sandbox._shibPlan = Object.create(null);
    sandbox._shibPlan[creep.name] = {
        key: 'W2N1,25,25,1,W1N1,,0,0,0,1,1,0,0,,,',
        heading: {x: 49, y: 25, roomName: 'W1N1'},
        target: {x: 49, y: 25, roomName: 'W1N1'},
        opts: {range: 0, claimRoute: ['W1N1', 'W2N1']},
    };

    const res = mod.shibMove(creep, dest, {range: 1});
    assert.strictEqual(res, false);
    assert.strictEqual(creep.memory._claimAbort, 'W2N1');
    assert.strictEqual(shibStore[creep.name].path, undefined);
    assert.strictEqual(sandbox._shibPlan[creep.name], undefined);
});

console.log(`ALL ${passed} TESTS PASSED`);
