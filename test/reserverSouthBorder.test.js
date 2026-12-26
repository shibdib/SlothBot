'use strict';
/*
 * Regression test: E41S28 reserver must not bounce on the south border.
 *
 * Scenario: reserver stands on E41S27 south exit (25,49), its stored
 * route is [E41S27, E41S28] (next hop beyond the south exit, then walk
 * to the controller in E41S28), but an incomplete hop search cleared
 * the active path step. Exit recovery must defer to the route instead
 * of stepping inland (which bounced it north every tick).
 *
 * Run directly: node test/reserverSouthBorder.test.js
 * Also registers with jest/mocha-style test() when available.
 * Fails on the pre-fix code (routeCrossingDestExit / idleOffExitDecide
 * required an active path step) and passes with the fix.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const TOP = 1, RIGHT = 3, BOTTOM = 5, LEFT = 7;
const repoRoot = path.resolve(__dirname, '..');

function readIfExists(rel) {
    const full = path.join(repoRoot, rel);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
}
function extract(src, startMarker, endMarkers) {
    const start = src.indexOf(startMarker);
    if (start < 0) return null;
    let end = src.length;
    for (const m of endMarkers) {
        const i = src.indexOf(m, start + startMarker.length);
        if (i >= 0 && i < end) end = i;
    }
    return src.slice(start, end);
}

const exitsByRoom = {
    E41S27: {1: 'E41S26', 3: 'E42S27', 5: 'E41S28', 7: 'E40S27'},
    E41S28: {1: 'E41S27', 3: 'E42S28', 5: 'E41S29', 7: 'E40S28'},
};
const GameMock = {
    map: {
        describeExits: (room) => exitsByRoom[room] || null,
    },
};
const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
function stepXYMock(pos, dir) {
    const x = pos.x + DX[dir], y = pos.y + DY[dir];
    if (x < 0 || x > 49 || y < 0 || y > 49) return null;
    return {x: x, y: y, roomName: pos.roomName};
}
function cardinalExitRoomNameMock(pos, dir) {
    const exits = exitsByRoom[pos.roomName];
    if (!exits) return null;
    if (DX[dir] > 0 && DY[dir] === 0) return exits[RIGHT] || null;
    if (DX[dir] < 0 && DY[dir] === 0) return exits[LEFT] || null;
    if (DY[dir] < 0 && DX[dir] === 0) return exits[TOP] || null;
    if (DY[dir] > 0 && DX[dir] === 0) return exits[BOTTOM] || null;
    return null;
}
function posAfterMoveMock(pos, dir) {
    const next = stepXYMock(pos, dir);
    if (next) return next;
    const room = cardinalExitRoomNameMock(pos, dir);
    if (!room) return null;
    return {x: Math.max(0, Math.min(49, pos.x + DX[dir])), y: Math.max(0, Math.min(49, pos.y + DY[dir])), roomName: room};
}

function loadRouteCrossing() {
    const src = readIfExists('default/modules/pathFinder/pathMove.js');
    assert.ok(src, 'pathMove.js not found');
    const code = extract(src, 'function routeCrossingDestExit', ['\nfunction isEconomyPathMover']);
    assert.ok(code, 'routeCrossingDestExit not found in pathMove.js');
    let currentState = null;
    const factory = new Function(
        'getShibMove', 'stepXY', 'posAfterMove', 'cardinalExitRoomName', 'Game', 'TOP', 'RIGHT', 'BOTTOM', 'LEFT',
        code + '\nreturn routeCrossingDestExit;'
    );
    const fn = factory(
        () => currentState, stepXYMock, posAfterMoveMock, cardinalExitRoomNameMock,
        GameMock, TOP, RIGHT, BOTTOM, LEFT
    );
    return {fn: fn, setState: (s) => { currentState = s; }};
}

function loadIdleOffExitDecide() {
    const candidates = [
        readIfExists('default/prototypes/prototype.creep.js'),
        readIfExists('.pipeline-slices/bf-bug-20261223-084308185-3-fix3/default__prototypes__prototype.creep.js.slice.js'),
    ].filter(Boolean);
    assert.ok(candidates.length, 'prototype.creep.js not found');
    let code = null;
    for (const src of candidates) {
        const c = extract(src, 'function idleOffExitDecide', ['\n// A non-exempt civilian', '\nfunction idleOffExitFirst']);
        if (c && c.indexOf('moveState') >= 0) { code = c; break; }
        if (c && !code) code = c;
    }
    assert.ok(code, 'idleOffExitDecide not found in prototype.creep.js');
    let currentState = null;
    let travelRoom = null;
    let inlandCalls = 0;
    const factory = new Function(
        'getShibMove', 'exitBounceActive', 'pathLeavesForSameRoomTarget', 'pathIsSameRoomDetour',
        'creepTravelRoom', 'creepRouteEntersDest', 'isSquadCreep', 'isQuadCreep',
        'Game', 'TOP', 'RIGHT', 'BOTTOM', 'LEFT', 'stepInlandOffExit',
        code + '\nreturn idleOffExitDecide;'
    );
    const fn = factory(
        () => currentState,
        () => false, () => false, () => false,
        () => travelRoom, () => false, () => false, () => false,
        GameMock, TOP, RIGHT, BOTTOM, LEFT,
        () => { inlandCalls++; return true; }
    );
    return {
        fn: fn,
        setState: (s) => { currentState = s; },
        setTravelRoom: (r) => { travelRoom = r; },
        inlandCalls: () => inlandCalls,
        resetInland: () => { inlandCalls = 0; },
    };
}

function southCreep(memory) {
    return {
        pos: {x: 25, y: 49, roomName: 'E41S27'},
        room: {name: 'E41S27'},
        memory: memory || {role: 'reserver', destination: 'E41S26'},
    };
}

function runAll() {
    // pathMove: no active path, stored route next hop beyond south exit.
    const rc = loadRouteCrossing();
    rc.setState({route: ['E41S27', 'E41S28'], fullRoute: ['E41S27', 'E41S28'], targetRoom: 'E41S27'});
    assert.strictEqual(rc.fn(southCreep()), true,
        'routeCrossingDestExit must defer on south exit when route next hop is E41S28 (no path step)');

    // pathMove: options route, no stored route/path.
    rc.setState({targetRoom: 'E41S27'});
    assert.strictEqual(rc.fn(southCreep(), {route: ['E41S27', 'E41S28']}), true,
        'routeCrossingDestExit must defer when options.route crosses south exit');

    // pathMove: active path step south into destination (sanity).
    rc.setState({path: '5', route: ['E41S27', 'E41S28'], targetRoom: 'E41S28'});
    assert.strictEqual(rc.fn(southCreep({role: 'reserver', destination: 'E41S28'})), true,
        'routeCrossingDestExit must defer for active south crossing into E41S28');

    // pathMove negative control: route next hop is north, creep on south exit.
    rc.setState({route: ['E41S27', 'E41S26'], targetRoom: 'E41S27'});
    assert.strictEqual(rc.fn(southCreep()), false,
        'routeCrossingDestExit must not defer when route does not cross this exit');

    // prototype idle: no active path, stored route beyond south exit -> no inland step.
    const idle = loadIdleOffExitDecide();
    const creep = southCreep();
    idle.setTravelRoom('E41S26');
    idle.setState({route: ['E41S27', 'E41S28'], targetRoom: 'E41S27'});
    idle.resetInland();
    assert.strictEqual(idle.fn(creep, creep.pos), false,
        'idleOffExitDecide must defer (return false) for reserver route crossing south exit');
    assert.strictEqual(idle.inlandCalls(), 0,
        'idleOffExitDecide must not step inland off E41S27 south exit when route enters E41S28');

    // prototype negative control: route next hop north, on south exit -> step inland.
    idle.setState({route: ['E41S27', 'E41S26'], targetRoom: 'E41S26'});
    idle.resetInland();
    assert.strictEqual(idle.fn(creep, creep.pos), true,
        'idleOffExitDecide should step inland when route does not cross this exit');
    assert.strictEqual(idle.inlandCalls(), 1,
        'idleOffExitDecide should call stepInlandOffExit in the negative control');

    console.log('reserverSouthBorder: all assertions passed');
}

if (typeof test === 'function') {
    test('E41S28 reserver does not bounce on south border', runAll);
} else {
    runAll();
}
