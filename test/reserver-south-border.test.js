'use strict';

// Regression: a reserver on the south exit tile of the room before its
// destination (E41S27 y=49 -> E41S28) must keep crossing into the destination.
// recoverIncompletePath used to step inland and clear the route, so the engine
// carried the creep back and it bounced on the border forever.

const assert = require('assert');
const path = require('path');
const Module = require('module');

const BOTTOM = 5;
const calls = {stepInland: 0, moves: []};

function loose(overrides) {
    const base = {};
    return new Proxy(base, {
        get(target, key) {
            if (key in overrides) return overrides[key];
            if (key in target) return target[key];
            if (typeof key === 'symbol' || key === 'then') return undefined;
            return () => undefined;
        },
    });
}

let shibState = null;

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn},
    pathState: {
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath: () => {},
        pathFlagOn: () => false,
    },
    pathUtils: loose({
        getShibMove: () => shibState,
        clearShibMove: () => {
            shibState = null;
        },
        clearTrailerTowState: () => {},
        normalizePos: (p) => p,
        inRangeSameRoom: () => false,
    }),
    pathFormation: loose({
        onExitTile: (p) => p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49,
        stepInlandOffExit: () => {
            calls.stepInland++;
            return true;
        },
        isSquadCreep: () => false,
    }),
    pathTraffic: loose({markMoveBlocked: () => {}}),
    pathMatrix: loose({roomIsSkName: () => false}),
    pathTow: loose({}),
    pathRoute: loose({}),
    pathPathCache: loose({}),
};

global.Game = {
    time: 100,
    creeps: {},
    map: {
        describeExits: (room) => (room === 'E41S27' ? {5: 'E41S28', 1: 'E41S26'} : {}),
    },
};
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_BUSY = -4;

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.call(this, request, parent, isMain);
};

let pathMove;
try {
    pathMove = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js'));
} finally {
    Module._load = origLoad;
}

function makeReserver(x, y, roomName) {
    return {
        name: 'res1',
        id: 'res1id',
        fatigue: 0,
        pos: {x, y, roomName},
        room: {name: roomName},
        memory: {role: 'reserver', destination: 'E41S28', colony: 'E41S25'},
        move(dir) {
            calls.moves.push(dir);
            return OK;
        },
    };
}

function reset() {
    calls.stepInland = 0;
    calls.moves = [];
    shibState = null;
}

function run(name, fn) {
    reset();
    try {
        fn();
        console.log('ok - ' + name);
    } catch (e) {
        console.error('not ok - ' + name);
        throw e;
    }
}

run('route stepping into the destination is recognized on the south exit', () => {
    const creep = makeReserver(20, 49, 'E41S27');
    shibState = {path: String(BOTTOM), target: {x: 25, y: 25, roomName: 'E41S28'}};
    assert.strictEqual(pathMove.routeCrossingDestExit(creep), true);
});

run('recoverIncompletePath crosses into E41S28 instead of stepping inland', () => {
    const creep = makeReserver(20, 49, 'E41S27');
    shibState = {path: String(BOTTOM) + '55', target: {x: 25, y: 25, roomName: 'E41S28'}};
    const result = pathMove.recoverIncompletePath(creep, {targetRoom: 'E41S28'});
    assert.strictEqual(result, true);
    assert.strictEqual(calls.stepInland, 0, 'must not step inland off the destination-facing exit');
    assert.deepStrictEqual(calls.moves, [BOTTOM]);
    assert.ok(shibState && shibState.path, 'route must be kept');
});

run('recoverIncompletePath still steps inland when the exit is not the route step', () => {
    const creep = makeReserver(20, 49, 'E41S27');
    // Next step goes inland (TOP), not into the destination.
    shibState = {path: '1', target: {x: 25, y: 25, roomName: 'E41S28'}};
    pathMove.recoverIncompletePath(creep, {targetRoom: 'E41S28'});
    assert.strictEqual(calls.stepInland, 1);
    assert.deepStrictEqual(calls.moves, []);
});
