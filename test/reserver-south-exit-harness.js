/*
 * Regression: a reserver standing on the south exit (y=49) of E41S28, whose
 * destination is the room across that exit, must not be stepped back inland
 * while its path search is incomplete. Run: node test/reserver-south-exit-harness.js
 */
'use strict';
const path = require('path');
const Module = require('module');
const fs = require('fs');
const vm = require('vm');
const nodeAssert = require('assert');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const TOP = 1;
const RIGHT = 3;
const BOTTOM = 5;
const LEFT = 7;

let inlandCalls = 0;

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn},
    pathState: {
        DEFAULT_MAXOPS: 1500,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath() {},
        pathFlagOn: () => false,
    },
    pathUtils: {
        normalizePos: (p) => (p ? {x: p.x, y: p.y, roomName: p.roomName} : null),
        clearTrailerTowState() {},
        tryPullSwapThrough: () => false,
        isPullSwapBlocker: () => false,
        isImmobileBlocker: () => false,
        isParkedWorkTile: () => false,
        getShibMove: (c) => c.memory._shibMove,
        setShibMove: (c, s) => (c.memory._shibMove = s),
        ensureShibMove: (c) => c.memory._shibMove || (c.memory._shibMove = {}),
        clearShibMove: (c) => {
            delete c.memory._shibMove;
        },
        roomNeedsMazeOps: () => false,
        getMoveWeight() {},
        inRangeSameRoom: (a, b, r) => a.roomName === b.roomName
            && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (r == null ? 1 : r),
    },
    pathTow: {requestTow: () => false, needsTow: () => false},
    pathRoute: {
        findRoute: () => ['E41S28', 'E41S27'],
        findSectorCenterRoute: () => null,
        greedyExitRooms: () => [],
        deleteRoute() {},
        estimateClaimRouteTicks: () => 0,
        exitHopTarget: () => null,
        onExitToward: () => false,
        attachStagingAvoid() {},
        attachRemoteDenialAvoid() {},
        filterAvoidedRooms: (rooms) => rooms,
        applySameRoomDetour: (o, t, result) => result,
        allowSameRoomDetour: () => false,
        sameRoomDetourRooms: () => [],
        sameRoomSearchNeedsDetour: () => false,
        SAME_ROOM_DETOUR_OPS: 6000,
        considerPortalShortcut: () => null,
    },
    pathFormation: {
        isSquadCreep: () => false,
        wouldEnterDest: () => false,
        posAfterMove: () => null,
        stepInlandOffExit: () => {
            inlandCalls++;
            return true;
        },
        onExitTile: (p) => p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49,
    },
    pathPathCache: {
        getPath: () => undefined,
        cachePath() {},
        serializePath: (pos, p) => p,
    },
    pathMatrix: {
        getMatrix: () => null,
        skAdviseStep: () => null,
        skStepOut() {},
        roomIsSkName: () => false,
    },
    pathTraffic: {
        creepWinsTraffic: () => false,
        findOccupyingCreep: () => null,
        findYieldDirection: () => 0,
        yieldOccupant() {},
        isBumperCandidate: () => false,
        isHomeRoomYieldingSquad: () => false,
        isIdleWaiting: () => false,
        markMoveBlocked() {},
        tryTrafficSwap: () => false,
        tryIdleSwap: () => false,
        tryStepAround: () => false,
        occupantIsLeaving: () => false,
        occupantWantsPos: () => false,
        vacatePos: () => null,
        isVacateProtected: () => false,
        workAnchor: () => null,
    },
};

const realLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

global.TOP = TOP;
global.RIGHT = RIGHT;
global.BOTTOM = BOTTOM;
global.LEFT = LEFT;
global.Creep = function Creep() {};
global.INTEL = {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};
global.pfSearch = () => ({incomplete: true, path: [], ops: 0, cost: 0});
global.Game = {
    time: 100,
    rooms: {},
    creeps: {},
    map: {
        describeExits: (room) => (room === 'E41S28'
            ? {[TOP]: 'E41S29', [BOTTOM]: 'E41S27'}
            : {}),
        getRoomLinearDistance: () => 1,
    },
};

const pathMove = require(path.join(__dirname, '../default/modules/pathFinder/pathMove.js'));

function makeReserver() {
    return {
        name: 'res1',
        memory: {role: 'reserver', destination: 'E41S27', colony: 'E41S28'},
        room: {name: 'E41S28'},
        pos: {x: 25, y: 49, roomName: 'E41S28'},
        fatigue: 0,
        spawning: false,
        hits: 100,
        hitsMax: 100,
        move() {
            return 0;
        },
    };
}

// Reserver on the south exit, path to the controller room unsearched.
// Each tick used to step it back inland off the exit toward its own room.
function testSouthExitReserverNotStepped() {
    const creep = makeReserver();
    const target = new RoomPosition(25, 25, 'E41S27');
    for (let t = 0; t < 2; t++) {
        Game.time++;
        pathMove.shibMove(creep, target, {range: 1});
    }
    assert(inlandCalls === 0,
        'reserver on the south exit facing its destination is not stepped inland, got ' + inlandCalls);
}

testSouthExitReserverNotStepped();

// Source-level regression for the border recovery path. The slice build splices
// these regions back into the files below before running this harness.
function sourceSection(source, start, end) {
    const from = source.indexOf(start);
    nodeAssert(from >= 0, 'Missing source section: ' + start);
    const to = source.indexOf(end, from + start.length);
    nodeAssert(to >= 0, 'Missing source section end: ' + end);
    return source.slice(from, to);
}

const creepSource = fs.readFileSync(
    path.join(__dirname, '../default/prototypes/prototype.creep.js'), 'utf8'
);
const moveSource = fs.readFileSync(
    path.join(__dirname, '../default/modules/pathFinder/pathMove.js'), 'utf8'
);
const routeSource = sourceSection(
    creepSource,
    'function creepRouteEntersDest(creep, dest) {',
    '\nfunction clearBorderHold(creep) {'
);
const borderSource = sourceSection(
    creepSource,
    'Creep.prototype.borderCheck = function () {',
    '\n\nconst BOOST_AMOUNT_PER_PART'
).replace('Creep.prototype.borderCheck = function () {', 'function borderCheck() {');
const stepOffSource = sourceSection(
    moveSource,
    'function stepOffArrivalExit(creep, options) {',
    '\n// True when the creep stands'
);
const hasCardinalFallback = moveSource.includes('function cardinalExitRoomName(pos, dir) {');
const exitFacesSource = sourceSection(
    moveSource,
    'function exitFacesRoom(creep, roomName) {',
    hasCardinalFallback
        ? '\n// Return the room entered by a cardinal exit step.'
        : '\n// Economy movers only:'
);
const cardinalSource = hasCardinalFallback
    ? sourceSection(
        moveSource,
        'function cardinalExitRoomName(pos, dir) {',
        '\n// Economy movers only:'
    )
    : '';
const crossingSource = sourceSection(
    moveSource,
    'function routeCrossingDestExit(creep) {',
    '\nfunction isEconomyPathMover(creep) {'
);

const recoveryExits = {
    E41S27: {1: 'E41S26', 3: 'E42S27', 5: 'E41S28', 7: 'E40S27'},
    E41S28: {1: 'E41S27', 3: 'E42S28', 5: 'E41S29', 7: 'E40S28'},
};

const recovery = {
    console,
    Game: {
        time: 100,
        map: {describeExits: (roomName) => recoveryExits[roomName]},
    },
    Memory: {targetRooms: {}, auxiliaryTargets: {}},
    INTEL: {},
    FRIENDLIES: [],
    FRIENDLIES_SET: new Set(),
    TOP: 1,
    RIGHT: 3,
    BOTTOM: 5,
    LEFT: 7,
    OK: 0,
    ERR_TIRED: -11,
    ERR_BUSY: -4,
    log: {a() {}, d() {}, e() {}},
    roomLink: (roomName) => roomName,
    getShibMove: (creep) => creep._moveState,
    clearShibMove: (creep) => { creep._moveState = null; },
    creepTravelRoom: (creep) => creep.pos.roomName,
    isQuadCreep: () => false,
    isSquadCreep: () => false,
    noteExitArrival: () => true,
    pathIsSameRoomDetour: () => false,
    pathLeavesForSameRoomTarget: () => false,
    squadDestExitSlide: () => false,
    forceOffExit: (creep) => { creep.bounces++; },
    stepInlandOffExit: (creep) => { creep.inland++; return true; },
    onExitTile: (p) => !!p && (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49),
    onExitToward: () => false,
    liveBorderHold: () => 1,
    clearBorderHold() {},
    stepXY(p, dir) {
        const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1][dir] || 0;
        const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1][dir] || 0;
        const x = p.x + dx;
        const y = p.y + dy;
        if (x < 0 || x > 49 || y < 0 || y > 49) return null;
        return {x, y, roomName: p.roomName};
    },
    // Deliberately leave the position in-room. The fix must still recognize
    // the south crossing through describeExits instead of bouncing inland.
    posAfterMove: (p) => ({x: p.x, y: p.y, roomName: p.roomName}),
};

vm.createContext(recovery);
vm.runInContext(
    [routeSource, borderSource, stepOffSource, exitFacesSource, cardinalSource, crossingSource].join('\n'),
    recovery,
    {filename: 'reserver-south-exit-recovery.js'}
);

function recoveryPos(x, y, roomName) {
    return {
        x,
        y,
        roomName,
        getAdjacentPosition(dir) {
            const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1][dir] || 0;
            const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1][dir] || 0;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) return null;
            return recoveryPos(nx, ny, roomName);
        },
        getRangeTo(other) {
            const p = other.pos || other;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
    };
}

function makeRecoveryReserver() {
    return {
        name: 'resE41S28',
        pos: recoveryPos(25, 49, 'E41S27'),
        room: {name: 'E41S27'},
        memory: {role: 'reserver', destination: 'E41S28'},
        _moveState: {
            path: '5', // BOTTOM, across E41S27's south border into E41S28.
            targetRoom: 'E41S28',
            target: {x: 25, y: 25, roomName: 'E41S28'},
            route: ['E41S27', 'E41S28'],
        },
        bounces: 0,
        inland: 0,
        attackInRange() {},
        healInRange() {},
    };
}

// The active crossing must win before noteExitArrival clears the route and
// forces the reserver inland. Without the early guard this returns true and
// increments bounces, reproducing the south-border ping-pong.
const borderCreep = makeRecoveryReserver();
nodeAssert.strictEqual(
    recovery.borderCheck.call(borderCreep),
    false,
    'borderCheck must defer to the reserver route crossing into E41S28'
);
nodeAssert.strictEqual(borderCreep.bounces, 0, 'the south crossing must not forceOffExit');
nodeAssert.strictEqual(borderCreep.inland, 0, 'the south crossing must not step inland');

// A hop search may retain the final room only in target/fullRoute.
const routeOnlyCreep = makeRecoveryReserver();
routeOnlyCreep.memory.destination = undefined;
routeOnlyCreep._moveState = {
    path: '5',
    targetRoom: 'E41S27',
    target: {x: 25, y: 25, roomName: 'E41S28'},
    fullRoute: ['E41S27', 'E41S28'],
};
nodeAssert.strictEqual(
    recovery.creepRouteEntersDest(routeOnlyCreep, 'E41S27'),
    true,
    'target/fullRoute must identify the E41S28 south crossing'
);

// Path recovery must recognize the same crossing even when posAfterMove did
// not wrap the south edge and memory.destination is not populated.
const pathCreep = makeRecoveryReserver();
pathCreep.memory.destination = undefined;
pathCreep._moveState = {
    path: '5',
    targetRoom: 'E41S28',
    target: {x: 25, y: 25, roomName: 'E41S28'},
    fullRoute: ['E41S27', 'E41S28'],
};
nodeAssert.strictEqual(
    recovery.stepOffArrivalExit(pathCreep, {}),
    false,
    'path recovery must not step the reserver inland on the south border'
);
nodeAssert.strictEqual(pathCreep.inland, 0, 'path recovery issued an inland bounce');
nodeAssert.strictEqual(recovery.routeCrossingDestExit(pathCreep), true);

// Model the engine applying the BOTTOM intent, then the role walking to its
// controller stand and issuing the normal reserve intent in E41S28.
borderCreep.pos = recoveryPos(25, 0, 'E41S28');
borderCreep.room = {name: 'E41S28'};
borderCreep.pos = recoveryPos(25, 1, 'E41S28');
const controller = {pos: recoveryPos(25, 2, 'E41S28'), reservedBy: null};
borderCreep.reserveController = function (target) {
    if (this.pos.getRangeTo(target) > 1) return -9;
    target.reservedBy = this.name;
    return recovery.OK;
};
nodeAssert.strictEqual(borderCreep.reserveController(controller), recovery.OK);
nodeAssert.strictEqual(controller.reservedBy, borderCreep.name);

console.log('PASS reserver south-exit recovery and E41S28 controller reservation');

if (failed) {
    console.error('reserver-south-exit-harness: ' + failed + ' failure(s)');
    process.exit(1);
}
console.log('reserver-south-exit-harness: PASS');
