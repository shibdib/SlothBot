/*
 * Regression: a reserver standing on the south exit (y=49) of E41S28, whose
 * destination is the room across that exit, must not be stepped back inland
 * while its path search is incomplete. Run: node test/reserver-south-exit-harness.js
 */
'use strict';
const path = require('path');
const Module = require('module');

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

if (failed) {
    console.error('reserver-south-exit-harness: ' + failed + ' failure(s)');
    process.exit(1);
}
console.log('reserver-south-exit-harness: PASS');
