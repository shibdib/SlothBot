'use strict';

// Regression: a reserver standing on the south exit of E41S27 whose next route
// hop is E41S28 must not be stepped inland. Before the fix, recoverIncompletePath
// only checked memory.destination and the hop target, so the travel room was
// ignored and the creep bounced off the border.

const assert = require('assert');
const Module = require('module');
const path = require('path');

const TOP = 1, RIGHT = 3, BOTTOM = 5, LEFT = 7;
global.TOP = TOP;
global.RIGHT = RIGHT;
global.BOTTOM = BOTTOM;
global.LEFT = LEFT;

const EXITS = {
    E41S27: {[TOP]: 'E41S26', [RIGHT]: 'E40S27', [BOTTOM]: 'E41S28', [LEFT]: 'E42S27'},
};
global.Game = {
    time: 1000,
    map: {describeExits: (name) => EXITS[name] || null},
    rooms: {},
    creeps: {},
};
global.RoomPosition = class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
};
global.Creep = class Creep {};
global.INTEL = {};
global.MY_USERNAME = 'me';
global.log = {a() {}, d() {}, e() {}};

function stub(overrides) {
    return new Proxy(overrides, {
        get(target, key) {
            if (key in target) return target[key];
            if (typeof key === 'symbol' || key === 'then') return undefined;
            return () => undefined;
        },
    });
}

let stepInlandCalls = 0;
const shibState = Object.create(null);

const STUBS = {
    'tools.profiler': stub({registerFN: (fn) => fn}),
    pathState: stub({
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 2,
        pathFlagOn: () => false,
    }),
    pathUtils: stub({
        normalizePos: (p) => p,
        getShibMove: (c) => shibState[c.name],
        setShibMove: (c, s) => (shibState[c.name] = s),
        ensureShibMove: (c) => shibState[c.name] || (shibState[c.name] = {}),
        clearShibMove: (c) => {
            delete shibState[c.name];
        },
        creepTravelRoom: (c) => c.memory.hopRoom || c.memory.destination,
        inRangeSameRoom: () => false,
    }),
    pathRoute: stub({}),
    pathTow: stub({requestTow: () => false, needsTow: () => false}),
    pathFormation: stub({
        isSquadCreep: () => false,
        isQuadCreep: () => false,
        onExitTile: (p) => p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49,
        stepInlandOffExit: () => {
            stepInlandCalls++;
            return true;
        },
    }),
    pathPathCache: stub({getPath: () => null, cachePath: () => {}}),
    pathMatrix: stub({roomIsSkName: () => false}),
    pathTraffic: stub({isTileWalkable: () => true}),
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    return origLoad.apply(this, arguments);
};

const movePath = path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js');
const pathMove = require(movePath);

function reserverOnSouthExit() {
    return {
        name: 'res1',
        pos: new RoomPosition(25, 49, 'E41S27'),
        room: {name: 'E41S27'},
        memory: {role: 'reserver', destination: 'E41S29', hopRoom: 'E41S28'},
        move() {
            return 0;
        },
    };
}

// The travel room (next hop) is the south neighbor, so the exit leads toward it.
const creep = reserverOnSouthExit();
const pathInfo = {targetRoom: 'E41S27', target: {x: 25, y: 25, roomName: 'E41S27'}};
const result = pathMove.recoverIncompletePath(creep, pathInfo);

assert.strictEqual(result, false, 'reserver on the south exit should defer to the route, not step inland');
assert.strictEqual(stepInlandCalls, 0, 'stepInlandOffExit must not run for a route crossing into the next hop');

console.log('reserverSouthExit regression: ok');
