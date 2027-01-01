'use strict';
// Spawned homeDefense longbows used to sit idle: operationManagement had no
// case, so performRoleActions returned without fighting. This loads the real
// role and runs it.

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
global.Memory = {targetRooms: {}, auxiliaryTargets: {}};
global.Game = {time: 11, creeps: {}, rooms: {}, map: {}, getObjectById: () => null};
global.Creep = function Creep() {};
global.log = {a: () => {}};
const noop = function () {};
const makeStub = () => new Proxy({}, {
    get: (t, p) => {
        if (p === 'registerClass') return noop;
        if (p === 'contestDestLive') return () => false;
        return typeof p === 'string' ? noop : undefined;
    },
});

function loadRole(rel) {
    const abs = path.join(ROOT, 'default', 'roles', rel);
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === abs) return makeStub();
        return orig.apply(this, arguments);
    };
    delete require.cache[abs];
    try { return require(abs); } finally { Module._load = orig; }
}

function mkCreep(op) {
    return {
        name: 'hd1',
        memory: {role: 'longbow', operation: op, destination: 'W0N1', colony: 'W0N1'},
        room: {
            name: 'W0N1',
            controller: {my: true},
            hostileCreeps: [{id: 'kiter'}],
            hostileStructures: [],
        },
        pos: {x: 20, y: 20, roomName: 'W0N1', getRangeTo() { return 10; }},
        tryToBoost() { return false; },
        healInRange() {},
        formSquad() { return false; },
        guardRoom() { this._guarded = true; },
        handleMilitaryCreep(barrier, rampart) {
            this._fought = true;
            this._rampartArg = rampart;
            return true;
        },
        fleeHome() { this._fled = true; },
    };
}

{
    const Role = loadRole('role.longbow.js');
    const creep = mkCreep('homeDefense');
    new Role(creep);
    assert(creep._guarded === true, 'a spawned homeDefense longbow calls guardRoom');
    assert(!creep._fled, 'homeDefense does not recycle/flee instead of fighting');
}

{
    const Role = loadRole('role.longbow.js');
    const creep = mkCreep('homeDefense');
    creep.tryToBoost = function () { this._boosted = true; return true; };
    new Role(creep);
    assert(!creep._boosted, 'tasked homeDefense longbows skip boost wait when hostiles are in the room');
    assert(creep._guarded === true, 'tasked leftover longbows still call guardRoom');
}

{
    const Role = loadRole('role.longbow.js');
    const creep = mkCreep('guard');
    new Role(creep);
    assert(creep._guarded === true, 'guard still calls guardRoom');
}

{
    const Role = loadRole('role.longbowSquad.js');
    const role = Object.create(Role.prototype);
    const home = {
        memory: {operation: 'homeDefense', destination: 'W0N1', colony: 'W0N1'},
        room: {name: 'W0N1'},
    };
    assert(role.cancelledDestAtHome(home) === false,
        'a homeDefense squad at home is not recycled as a cancelled dest');
    const other = {
        memory: {operation: 'roomDenial', destination: 'W0N3', colony: 'W0N1'},
        room: {name: 'W0N1'},
    };
    assert(role.cancelledDestAtHome(other) === true,
        'a cancelled siege dest at home still recycles');
}

{
    const Role = loadRole('role.longbowSquad.js');
    const creep = mkCreep('homeDefense');
    creep.memory.role = 'longbowSquad';
    creep.memory.misc = {waitFor: 2};
    const role = Object.create(Role.prototype);
    role.creep = creep;
    role.room = creep.room;
    role.isSquadCommitted = () => false;
    role.holdForWave = function () { this._held = true; return true; };
    role.handleSolo();
    assert(creep._guarded === true, 'homeDefense longbowSquad handleSolo guards instead of waiting');
    assert(!role._held, 'homeDefense does not sit in holdForWave');
}

{
    const Role = loadRole('role.longbow.js');
    const creep = mkCreep(undefined);
    delete creep.memory.operation;
    delete creep.memory.destination;
    creep.tryToBoost = function () { this._boosted = true; return true; };
    new Role(creep);
    assert(!creep._boosted, 'leftover longbows skip boost wait when hostiles are in the owned room');
    assert(creep._fought === true, 'leftover longbows fight the kiter instead of sitting on labs');
    assert(creep._rampartArg === false, 'leftover longbows skip fightFromRampart in an unsealed room');
}

{
    const Role = loadRole('role.longbow.js');
    const creep = mkCreep(undefined);
    delete creep.memory.operation;
    delete creep.memory.destination;
    creep.formSquad = function () { this._formed = true; return true; };
    new Role(creep);
    assert(!creep._formed, 'leftover longbows do not formSquad while a kiter is in the owned room');
    assert(creep._fought === true, 'skipping formSquad still fights the kiter');
}

{
    const Role = loadRole('role.longbowSquad.js');
    const role = Object.create(Role.prototype);
    role.creep = mkCreep('homeDefense');
    assert(role.shouldAttemptBoost() === false, 'homeDefense longbowSquads do not sit in labs');
}

if (failed) {
    console.error('home-defense-role-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('home-defense-role-harness: ok');
