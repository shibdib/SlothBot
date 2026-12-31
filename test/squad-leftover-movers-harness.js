'use strict';
// Slice 6: leftover movers deleted for grouped longbow. catchUpRoute is a
// no-op; handleSolo does not fleeHome a committed waitFor>1 remnant;
// shibSquadMovement is unused for longbow. Other ops keep a path.
// Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/squad-leftover-movers-harness.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');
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

const roleSrc = fs.readFileSync(ROLE, 'utf8');
const pathSquadSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'pathFinder', 'pathSquad.js'), 'utf8');
const protoSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'pathFinder', 'pathPrototypes.js'), 'utf8');
const testSquadSrc = fs.readFileSync(path.join(ROOT, 'default', 'roles', 'role.testSquad.js'), 'utf8');
const strongholdSrc = fs.readFileSync(path.join(ROOT, 'default', 'operations', 'operation.stronghold.js'), 'utf8');
const denialSrc = fs.readFileSync(path.join(ROOT, 'default', 'operations', 'operation.roomDenial.js'), 'utf8');

assert.ok(!/\.shibSquadMovement\s*\(/.test(roleSrc),
    'role.longbowSquad does not call shibSquadMovement');
assert.ok(pathSquadSrc.indexOf('Creep.prototype.shibSquadMovement') >= 0,
    'shibSquadMovement stays on the prototype for other grouped roles');
assert.ok(protoSrc.indexOf("this.memory.role === 'longbowSquad'") >= 0
    && protoSrc.indexOf('return false') >= 0,
    'grouped longbow shibMove returns false so the engine is the only path');
assert.ok(testSquadSrc.indexOf('forceSolo: true') >= 0,
    'testSquad keeps a forceSolo walk; it is not longbowSquad');
assert.ok(strongholdSrc.indexOf('options.squadMove') >= 0,
    'strongholdAttack still skips packed movement for the engine');
assert.ok(denialSrc.indexOf('options.squadMove') >= 0,
    'denyRoom still skips packed movement for the engine');
assert.ok(roleSrc.indexOf('this.releaseBorderPatrol') >= 0,
    'borderPatrol keeps its own walk on the longbow role');

function sliceFn(src, needle) {
    const i = src.indexOf(needle);
    assert.ok(i >= 0, needle + ' exists');
    let j = i + 1;
    let depth = 0;
    let started = false;
    for (; j < src.length && j < i + 2500; j++) {
        if (src[j] === '{') { depth++; started = true; }
        else if (src[j] === '}') {
            depth--;
            if (started && depth === 0) return src.slice(i, j + 1);
        }
    }
    return src.slice(i, i + 1200);
}

const catchUp = sliceFn(roleSrc, 'catchUpRoute(creep, leader)');
assert.ok(catchUp.indexOf('return false') >= 0, 'catchUpRoute is a no-op');
assert.ok(catchUp.indexOf('.shibMove') < 0, 'catchUpRoute does not shibMove');

const solo = sliceFn(roleSrc, 'handleSolo() {');
assert.ok(solo.indexOf("creep.fleeHome(true)") < 0,
    'handleSolo does not fleeHome a committed waitFor>1 remnant');
assert.ok(solo.indexOf('this.remnantHome(creep)') >= 0,
    'handleSolo hands remnants to remnantHome');
assert.ok(solo.indexOf("if (!creep.handleMilitaryCreep()) creep.fleeHome();") >= 0,
    'true solos still fleeHome after handleMilitaryCreep');

global.CREEP_LIFE_TIME = 1500;
global.Memory = {};
global.Game = {time: 100, creeps: {}, rooms: {}, map: {getRoomLinearDistance: () => 3}};
global.Creep = function Creep() {};
global.log = {a: () => {}};
const noop = function () {};
const makeStub = () => new Proxy({}, {get: (t, p) => (typeof p === 'string' ? noop : undefined)});

function loadRole() {
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === ROLE) return makeStub();
        return orig.apply(this, arguments);
    };
    delete require.cache[ROLE];
    try { return require(ROLE); } finally { Module._load = orig; }
}
const Role = loadRole();

const moves = [];
const creep = {
    name: 'f1', pos: {x: 25, y: 25, roomName: 'W0N4'},
    memory: {destination: 'E9N9', misc: {waitFor: 4, committedSize: 4, sealed: true}},
    shibMove(tile, o) { moves.push({tile, o}); return 0; },
    fleeHome() { this._fled = true; return true; },
    recycleCreep() { this._recycled = true; return 0; },
};
const leader = {name: 'L', pos: {x: 20, y: 20, roomName: 'W0N1'}, memory: {}};
const role = Object.create(Role.prototype);
role.creep = creep;
role.isSquadCommitted = () => true;
role.edgeDepth = () => 0;
role.oneOffForward = () => false;
role.routeExitTile = () => { throw new Error('catchUpRoute must not ask for a tile'); };
role.syncWave = () => false;
role.remnantHome = function (c) {
    this._remnant = c;
    return false;
};
role.handleLeader = function () { this._led = true; };
role.fireSquadCombat = () => {};
role.holdForWave = () => false;
role.entryInward = () => false;
role.applyBreachTarget = () => {};
role.pickBorderBreachTarget = () => null;

assert.strictEqual(role.catchUpRoute(creep, leader), false,
    'catchUpRoute is false for a far straggler');
assert.strictEqual(moves.length, 0, 'catchUpRoute issues no shibMove');

Role.prototype.handleSolo.call(role);
assert.ok(!creep._fled, 'a committed waitFor>1 remnant does not fleeHome');
assert.ok(role._remnant === creep, 'handleSolo asks remnantHome for that remnant');
assert.ok(!role._led, 'a remnant without a leader flag does not handleLeader');

console.log('squad-leftover-movers-harness: PASS');
