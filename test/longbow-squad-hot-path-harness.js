// Regression: grouped longbowSquad hot path with dojo debug off.
// Before the fix, armQuadTrace rebound all seven move wrappers on every tick,
// and performRoleActions called healSquad twice on a vacate tick.
'use strict';
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const ROLE = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');
const TRACE = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.trace.js');

let failed = 0;
function check(cond, msg) {
    if (cond) console.log('ok   ' + msg);
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Any unknown module resolves to a permissive stub.
function stub() {
    return new Proxy(Object.create(null), {
        get(target, prop) {
            if (typeof prop === 'symbol' || prop === 'then') return undefined;
            if (!(prop in target)) target[prop] = function () { return undefined; };
            return target[prop];
        },
    });
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'role.longbowSquad.trace') return origLoad.call(this, TRACE, parent, isMain);
    if (typeof request === 'string' && !request.startsWith('.') && !path.isAbsolute(request)
        && !Module.builtinModules.includes(request)) {
        return stub();
    }
    return origLoad.apply(this, arguments);
};

global.CREEP_LIFE_TIME = 1500;
global.Game = {time: 100, getObjectById: () => null};
global.Memory = {};

const RoleLongbowSquad = require(ROLE);

function makeCreep() {
    const creep = {
        id: 'c1',
        name: 'c1',
        spawning: false,
        fatigue: 0,
        memory: {grouped: true, misc: {}},
        pos: {x: 20, y: 20, roomName: 'W1N1'},
        room: {name: 'W1N1', spawns: [], hostileCreeps: [], hostileStructures: [], labs: []},
    };
    creep._moveWrites = 0;
    let move = function move() { return 0; };
    Object.defineProperty(creep, 'move', {
        configurable: true,
        get() { return move; },
        set(v) {
            creep._moveWrites++;
            move = v;
        },
    });
    const names = ['moveTo', 'moveByPath', 'shibMove', 'shibSquadMovement', 'cancelOrder', 'pull'];
    for (let i = 0; i < names.length; i++) creep[names[i]] = function () { return 0; };
    return creep;
}

function roleFor(creep) {
    const role = Object.create(RoleLongbowSquad.prototype);
    role.creep = creep;
    role.room = creep.room;
    return role;
}

// 1. Wrappers bind on the first tick only.
{
    const creep = makeCreep();
    const role = roleFor(creep);
    Game.time = 100;
    role.armQuadTrace(creep);
    const afterFirst = creep._moveWrites;
    for (let t = 101; t <= 120; t++) {
        Game.time = t;
        role.armQuadTrace(creep);
    }
    check(afterFirst > 0, 'first tick binds the move wrappers');
    check(creep._moveWrites === afterFirst, 'no wrapper rebind after the first tick');
}

// 2. A vacate tick heals once, not once in the branch and once in finally.
{
    const creep = makeCreep();
    const role = roleFor(creep);
    let heals = 0;
    role.rememberSiegePos = () => {};
    role.unjamSpawnApron = () => false;
    role.retireOrphan = () => false;
    role.retireContestOrphan = () => false;
    role.vacateBoostPad = () => true;
    role.housekeeping = () => false;
    role.syncQuadTrace = () => {};
    role.handleFollower = () => {};
    role.noteSiege = () => {};
    role.healSquad = () => { heals++; };
    Game.time = 200;
    role.performRoleActions();
    check(heals === 1, 'healSquad runs once on a vacate tick');
}

// 3. healSquad is idempotent within one tick.
{
    const creep = makeCreep();
    const role = roleFor(creep);
    let squadHeals = 0;
    role.squadMateHeal = () => {
        squadHeals++;
        return true;
    };
    Game.time = 300;
    role.healSquad(creep);
    role.healSquad(creep);
    check(squadHeals === 1, 'second healSquad call in the same tick is skipped');
}

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exitCode = 1;
} else {
    console.log('all longbow squad hot-path checks passed');
}
