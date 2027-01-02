'use strict';
// Regression: an uncommitted waitFor=4 leader must not reach squadEngine.run
// while holdForWave is holding the wave at muster. When the wave is complete
// (holdForWave returns false), run() must resume.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const roleFile = path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js');

function loadRole(stubs) {
    const code = fs.readFileSync(roleFile, 'utf8');
    const module = {exports: {}};
    const sandbox = {
        module,
        exports: module.exports,
        require(name) {
            if (!(name in stubs)) return new Proxy(function () {}, {
                get: () => () => undefined,
                apply: () => undefined,
            });
            return stubs[name];
        },
        console: {log() {}, error() {}},
        Game: {time: 100, getObjectById: () => null, creeps: {}},
        Memory: {},
        INTEL: {},
    };
    vm.runInNewContext(code, sandbox, {filename: roleFile});
    return module.exports;
}

// The real engine module, for its goal selection.
function loadEngine() {
    const engineFile = path.join(__dirname, '..', 'default', 'modules', 'squadEngine.js');
    const module = {exports: {}};
    const anything = new Proxy(function () {}, {
        get: () => () => undefined,
        apply: () => undefined,
    });
    const sandbox = {
        module,
        exports: module.exports,
        require: () => anything,
        console: {log() {}, error() {}},
        Game: {time: 100, getObjectById: () => null, creeps: {}},
        Memory: {},
        INTEL: {},
    };
    sandbox.global = sandbox;
    vm.runInNewContext(fs.readFileSync(engineFile, 'utf8'), sandbox, {filename: engineFile});
    return module.exports;
}

function run(holdResult, hostiles, opts) {
    const options = opts || {};
    const calls = {engineRun: 0, anchor: 0, goal: null};
    const stubs = {
        squadEngine: {
            run(role) {
                calls.engineRun++;
                if (options.engine) {
                    calls.goal = options.engine.run.formDefenseGoal(role, role.creep,
                        role.creep.memory.misc, role.isSquadCommitted());
                }
            },
        },
        pathAttackIntel: {},
        siegeLog: {},
        spawnState: {},
        militaryBudget: {},
        spawnIdleMilitary: {},
        pathUtils: {getShibSquadMove() {}, clearShibSquadMove() {}},
        'module.pathFinder': {QUAD_FOLLOWER_OFFSETS: []},
        pathTraffic: {},
        bodySiegeBoosts: {},
        'role.longbowSquad.trace': {trackDbg() {}},
        'tools.profiler': {registerClass() {}, registerObject() {}},
    };
    const Role = loadRole(stubs);
    const members = [
        {name: 'a', x: 10, y: 10, memory: {operation: 'x'}},
        {name: 'b', x: 11, y: 10, memory: {operation: 'x'}},
        {name: 'c', x: 10, y: 11, memory: {operation: 'x'}},
    ];
    const creep = {
        name: 'leader',
        x: 11, y: 11,
        pos: {x: 11, y: 11, roomName: 'W1N1'},
        room: {name: 'W1N1', hostileCreeps: hostiles || [], hostileStructures: []},
        findClosestEnemy: () => (hostiles || [])[0] || null,
        memory: {
            destination: options.destination || 'W1N1',
            operation: 'roomDenial',
            misc: {waitFor: 4},
            squadMembers: members.map(m => m.name),
        },
    };
    const self = {
        creep,
        room: creep.room,
        isQuad: () => true,
        isSquadCommitted: () => false,
        getSquad: () => members,
        holdForWave: () => holdResult,
        shouldRetreat: () => false,
        remnantHome: () => false,
        releaseBorderPatrol: () => false,
        squadRenewal: () => false,
        quadSafeHold: () => false,
        pinnedSquadBreach: () => null,
        holdSiegeStick: () => false,
        siegeCloseRange: () => 3,
        fireSquadCombat: () => {},
        entryInward: () => false,
        assertSquadIntent: () => {},
    };
    // Any helper not listed above is a no-op so the test exercises only
    // the forming/commit gate.
    const ctx = new Proxy(self, {
        get(t, prop) {
            if (prop in t) return t[prop];
            if (typeof prop === 'symbol') return undefined;
            return () => undefined;
        },
    });
    Role.prototype.handleLeader.call(ctx);
    return calls;
}

function assert(cond, msg) {
    if (!cond) {
        console.error('FAIL: ' + msg);
        process.exitCode = 1;
    } else {
        console.log('PASS: ' + msg);
    }
}

const muster = run(true);
assert(muster.engineRun === 0, 'forming leader holds at muster and does not call squadEngine.run');

const commit = run(false);
assert(commit.engineRun === 1, 'once holdForWave releases, squadEngine.run resumes');

const distantHostile = [{id: 'h1', x: 40, y: 40, owner: {username: 'enemy'}}];
const defend = run(true, distantHostile);
assert(defend.engineRun === 1, 'forming leader with a hostile in its room runs squadEngine past the muster hold');

const borderHostile = [{id: 'h2', x: 0, y: 25, owner: {username: 'enemy'}}];
const border = run(true, borderHostile);
assert(border.engineRun === 1, 'border-tile hostile is not ignored');

const clear = run(true, []);
assert(clear.engineRun === 0, 'room clear restores the muster hold');

// Partial squad (3 of 4) attacked in its form room, destination elsewhere.
const engine = loadEngine();
const raiders = [
    {id: 'far', pos: {x: 40, y: 40, roomName: 'W1N1'}},
    {id: 'edge', pos: {x: 0, y: 11, roomName: 'W1N1'}},
];
const away = run(true, raiders, {destination: 'W5N5', engine});
assert(away.engineRun === 1, 'partial squad away from its destination runs the engine');
assert(!!away.goal && away.goal.x === 0 && away.goal.y === 11,
    'goal is the nearest local hostile, even on a border tile');
assert(!!away.goal && away.goal.room === 'W1N1', 'squad stays in the form room, not the destination');
