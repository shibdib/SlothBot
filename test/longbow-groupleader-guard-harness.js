'use strict';
// Guards the quad trace arming in role.longbowSquad and the formup occupant.memory.groupLeader read.
// A missing memory used to throw: Cannot read properties of undefined (reading 'groupLeader').
// SB-220: loads the real role and calls armQuadTrace / syncQuadTrace instead of matching source text,
// and runs the real pathFormation stepInlandVia against a memory-less occupant.

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['default', 'default/modules', 'default/modules/pathFinder', 'default/modules/terminal',
    'default/modules/highCommand', 'default/modules/spawning', 'default/modules/bodies',
    'default/modules/roomPlanner', 'default/misc', 'default/roles', 'default/prototypes'];
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

global.CREEP_LIFE_TIME = 1500;
global.Memory = {};
global.Game = {time: 7, creeps: {}, rooms: {}, map: {}, getObjectById: () => null};
global.Creep = function Creep() {};
global.log = {a: () => {}};
const noop = function () {};
const makeStub = () => new Proxy({}, {get: (t, p) => (typeof p === 'string' ? noop : undefined)});

function loadRole() {
    const abs = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === abs) return makeStub();
        return orig.apply(this, arguments);
    };
    delete require.cache[abs];
    try { return require(abs); } finally { Module._load = orig; }
}
const Role = loadRole();

function mkCreep() {
    return {name: 'lsq1', move() { return 0; }, moveTo() { return 0; }, shibMove() { return 0; }, memory: {}};
}

// Already armed this tick: syncQuadTrace must not re-arm (the wrapper stays the one installed).
{
    const role = Object.create(Role.prototype);
    let arms = 0;
    const realArm = Role.prototype.armQuadTrace;
    role.armQuadTrace = function (c) { arms++; return realArm.call(this, c); };
    const creep = mkCreep();
    creep._quadTraceOn = Game.time;
    role.syncQuadTrace(creep);
    assert(arms === 0, 'an already-armed creep does not re-enter armQuadTrace');
    creep._quadTraceOn = Game.time - 1;
    role.syncQuadTrace(creep);
    assert(arms === 1, 'a stale arm stamp arms once');
    assert(creep._quadTraceOn === Game.time, 'arming stamps the creep with the current tick');
}

// Arming twice in one tick wraps the move functions only once.
{
    const role = Object.create(Role.prototype);
    const creep = mkCreep();
    const origMove = creep.move;
    role.armQuadTrace(creep);
    const wrapped = creep.move;
    assert(wrapped !== origMove, 'the first arm wraps creep.move');
    assert(creep._quadMoveOrig && creep._quadMoveOrig.move === origMove, 'the original move is saved once');
    role.armQuadTrace(creep);
    assert(creep.move === wrapped, 'a second arm in the same tick does not wrap again');
    assert(creep._quadMoveOrig.move === origMove, 'a second arm keeps the real original move');
    Game.time++;
    role.syncQuadTrace(creep);
    assert(creep._quadTraceOn === Game.time, 'the next tick re-arms');
    assert(creep._quadMoveOrig.move === origMove, 're-arming next tick still keeps the real original move');
}

// Formup mate rule (pathFormation.js canBeAskedToStep): an occupant with no memory
// must not throw. Drive the real exported stepInlandVia: the creep steps toward an
// in-room tile held by a friendly occupant, which is asked to step off.
{
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    Object.assign(global, {
        TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
        MOVE: 'move', OK: 0, LOOK_CREEPS: 'creep', LOOK_POWER_CREEPS: 'powerCreep', LOOK_STRUCTURES: 'structure',
        TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    });
    ['Room', 'RoomPosition', 'Structure', 'ConstructionSite', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'PowerCreep', 'Resource', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store', 'StructureContainer', 'StructureController', 'StructureExtension', 'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair', 'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank', 'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad', 'StructureStorage', 'StructureTerminal', 'StructureTower', 'StructureWall', 'Tombstone', 'OwnedStructure', 'StructureSpawn'].forEach((n) => { if (global[n] == null) global[n] = function () {}; });
    let occupant = null;
    global.RoomPosition = function (x, y, r) {
        this.x = x; this.y = y; this.roomName = r;
        this.lookFor = (t) => (t === LOOK_CREEPS && occupant && x === occupant.pos.x && y === occupant.pos.y) ? [occupant] : [];
        this.checkForImpassible = () => false;
        this.checkForWall = () => false;
        this.checkForObstacleStructure = () => false;
        this.checkForRoad = () => false;
        this.isExit = () => x === 0 || x === 49 || y === 0 || y === 49;
        this.isEqualTo = (p) => p.x === x && p.y === y && p.roomName === r;
        this.getDirectionTo = (p) => {
            const dx = Math.sign(p.x - x);
            const dy = Math.sign(p.y - y);
            for (let d = 1; d <= 8; d++) if (DX[d] === dx && DY[d] === dy) return d;
            return 0;
        };
        this.getAdjacentPosition = (d) => new RoomPosition(x + DX[d], y + DY[d], r);
        this.getRangeTo = (p) => Math.max(Math.abs(p.x - x), Math.abs(p.y - y));
    };
    const room = {name: 'W1N1', lookForAt: () => [], find: () => [], creeps: [], powerCreeps: []};
    global.Game.rooms = {W1N1: room};
    global.Game.powerCreeps = {};
    global.Game.map = {describeExits: () => ({}), getRoomTerrain: () => ({get: () => 0}), getRoomLinearDistance: () => 1};
    global.RawMemory = {get: () => '{}', set() {}};
    global.PathFinder = {CostMatrix: function () {}, search: () => ({path: [], incomplete: false}), use() {}};
    const formation = require(path.join(ROOT, 'default/modules/pathFinder/pathFormation.js'));

    function trial(mem) {
        Game.time++;
        const moves = [];
        occupant = {id: 'o', my: true, fatigue: 0, pos: new RoomPosition(25, 3, 'W1N1'), room,
            hasActiveBodyparts: () => true, move(d) { moves.push(['occupant', d]); return OK; }};
        if (mem !== undefined) occupant.memory = mem;
        room.creeps = [occupant];
        const creep = {id: 'c', my: true, fatigue: 0, pos: new RoomPosition(25, 2, 'W1N1'),
            move(d) { moves.push(['creep', d]); return OK; }};
        let threw = null;
        let res;
        try { res = formation.stepInlandVia(creep, [BOTTOM]); } catch (e) { threw = e; }
        return {res, threw, moves};
    }

    const none = trial(undefined);
    assert(!none.threw, 'a memory-less occupant does not throw: ' + (none.threw && none.threw.message));
    assert(none.res === true && none.moves.some((m) => m[0] === 'occupant') && none.moves.some((m) => m[0] === 'creep'),
        'a memory-less occupant is asked to step off and the creep steps in, moves=' + JSON.stringify(none.moves));
    const grouped = trial({grouped: true});
    assert(grouped.res === false && grouped.moves.length === 0,
        'a grouped occupant is not shoved, moves=' + JSON.stringify(grouped.moves));
}

if (failed) {
    console.error('longbow-groupleader-guard-harness: FAILED (' + failed + ')');
    process.exit(1);
}
console.log('longbow-groupleader-guard-harness: PASS');
