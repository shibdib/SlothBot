// Dojo SB-24: a follower in its leader's room is moved by the squad engine
// only; catchUpRoute must not add a solo walk the same tick (multi-move and
// the bounce back over the arrival exit).
// SB-220: loads the real role and calls catchUpRoute on fixture creeps instead of
// matching the source text.
'use strict';
const assert = require('assert');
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

global.CREEP_LIFE_TIME = 1500;
global.Memory = {};
let gapAnswer = 0;
global.Game = {time: 100, creeps: {}, rooms: {}, map: {getRoomLinearDistance: () => gapAnswer}};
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

function run(label, opts) {
    gapAnswer = opts.gap;
    const moves = [];
    const creep = {
        name: 'f1', pos: {x: opts.x == null ? 25 : opts.x, y: 25, roomName: opts.creepRoom},
        memory: {destination: 'E9N9'},
        shibMove(tile, o) { moves.push({tile, o}); return 0; },
    };
    const leader = {name: 'L', pos: {x: 20, y: 20, roomName: opts.leaderRoom}, memory: {}};
    if (opts.leaderSq) leader.memory.sq = opts.leaderSq;
    if (opts.lowTower) {
        leader.memory.destination = 'E9N9';
        global.Memory.targetRooms = {E9N9: {type: 'roomDenial', lowTower: 1}};
    } else {
        global.Memory.targetRooms = {};
    }
    const role = Object.create(Role.prototype);
    role.creep = creep;
    role.isSquadCommitted = () => opts.committed !== false;
    role.edgeDepth = () => (opts.edgeDepth == null ? 0 : opts.edgeDepth);
    role.oneOffForward = () => false;
    role.squadForWave = () => [creep];
    let tileAsked = 0;
    role.routeExitTile = () => { tileAsked++; return {x: 0, y: 25, roomName: opts.creepRoom}; };
    const ret = role.catchUpRoute(creep, leader);
    return {ret, moves, tileAsked, label};
}

// Same room as the leader: the engine owns the move, no solo walk.
let r = run('same room', {gap: 0, creepRoom: 'W0N1', leaderRoom: 'W0N1'});
assert.strictEqual(r.ret, false, 'same-room follower is left to the engine');
assert.strictEqual(r.moves.length, 0, 'same-room follower gets no solo shibMove');

// One room apart (mid-crossing): the engine drives the split quad too.
r = run('mid crossing', {gap: 1, creepRoom: 'W0N2', leaderRoom: 'W0N1'});
assert.strictEqual(r.ret, false, 'mid-crossing follower is left to the engine');
assert.strictEqual(r.moves.length, 0, 'mid-crossing follower gets no solo shibMove');

// Not committed: catch-up does nothing.
r = run('uncommitted', {gap: 3, creepRoom: 'W0N4', leaderRoom: 'W0N1', committed: false});
assert.strictEqual(r.ret, false, 'uncommitted follower is not caught up');
assert.strictEqual(r.moves.length, 0, 'uncommitted follower gets no solo shibMove');

// A straggler two or more rooms behind, on a side edge: it walks alone to its route exit.
r = run('straggler', {gap: 3, creepRoom: 'W0N4', leaderRoom: 'W0N1', edgeDepth: 0});
assert.strictEqual(r.ret, true, 'a far straggler on the side edge is routed by catchUpRoute');
assert.strictEqual(r.moves.length, 1, 'a far straggler gets exactly one solo shibMove');
assert.strictEqual(r.moves[0].o && r.moves[0].o.forceSolo, true, 'the straggler walk is forced solo');

// Low-tower no-progress: the engine owns the move while it forces a reform.
// The follower must not add a solo shibMove the same tick (one issuer).
r = run('lowtower no-progress', {gap: 3, creepRoom: 'W0N4', leaderRoom: 'W0N1', edgeDepth: 0, lowTower: true, leaderSq: {forceReform: 1, noProgress: 5}});
assert.strictEqual(r.ret, false, 'low-tower no-progress: follower does not solo shibMove while engine forces reform');
assert.strictEqual(r.moves.length, 0, 'low-tower no-progress: engine is the only move issuer');

// Low-tower straggler: engine-owned catch-up, never a solo shibMove that
// splits the 2x2 at the border, even without the no-progress counter.
r = run('lowtower straggler', {gap: 3, creepRoom: 'W0N4', leaderRoom: 'W0N1', edgeDepth: 0, lowTower: true});
assert.strictEqual(r.ret, false, 'low-tower straggler: follower does not solo shibMove');
assert.strictEqual(r.moves.length, 0, 'low-tower straggler: engine is the only move issuer');
global.Memory.targetRooms = {};

console.log('catchup-route-harness: PASS');
