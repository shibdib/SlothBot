'use strict';
// Slice 6: leftover movers deleted for grouped longbow. catchUpRoute is gone;
// handleSolo does not fleeHome a committed waitFor>1 remnant; extras beyond
// squad slots park/recycle; borderPatrol keeps engine ownership until the
// squad is together. shibSquadMovement is unused for longbow.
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
const engineSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'squadEngine.js'), 'utf8');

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
assert.ok(roleSrc.indexOf('catchUpRoute') < 0,
    'catchUpRoute is deleted; engine catch-up owns stragglers');
assert.ok(roleSrc.indexOf('routeExitTile') < 0
    && roleSrc.indexOf('forwardNeighbor') < 0
    && roleSrc.indexOf('oneOffForward') < 0
    && roleSrc.indexOf('sharedHop') < 0,
    'dead catchUpRoute helpers are deleted');
assert.ok(engineSrc.indexOf('stragglerCatchupIntent') >= 0
    && engineSrc.indexOf('FILE_MASK') >= 0,
    'engine catch-up paths a far straggler with FILE_MASK search');
assert.ok(/bringIn[\s\S]{0,1200}stragglerCatchupIntent/.test(engineSrc),
    'bringIn uses engine catch-up pathing, not a compass hop');
assert.ok(engineSrc.indexOf('catchupRouteHop') >= 0
    && engineSrc.indexOf('Game.map.findRoute') >= 0,
    'catch-up next room uses a cached findRoute');
assert.ok(engineSrc.indexOf('pathStepBlocked') >= 0
    && engineSrc.indexOf('needSearch') >= 0,
    'a live detour is followed until the slot or a blocked step');
assert.ok(engineSrc.indexOf('pruneStraggle') >= 0,
    'dead-creep straggle paths are pruned');
assert.ok(pathSquadSrc.indexOf('Nothing in default/ calls shibSquadMovement by name') >= 0,
    'pathSquad comment matches the call sites');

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

const solo = sliceFn(roleSrc, 'handleSolo() {');
assert.ok(solo.indexOf("creep.fleeHome(true)") < 0,
    'handleSolo does not fleeHome a committed waitFor>1 remnant');
assert.ok(solo.indexOf('this.remnantHome(creep)') >= 0,
    'handleSolo hands remnants to remnantHome');
assert.ok(solo.indexOf('this.offerReuse(creep)') >= 0,
    'handleSolo parks or recycles an ungrouped extra');
assert.ok(solo.indexOf("if (!creep.handleMilitaryCreep()) creep.fleeHome();") >= 0,
    'true solos still fleeHome after handleMilitaryCreep');

const patrol = sliceFn(roleSrc, 'releaseBorderPatrol(creep, fullSquad) {');
assert.ok(patrol.indexOf('room !== here') >= 0,
    'releaseBorderPatrol waits until every grouped body is in dest');

global.CREEP_LIFE_TIME = 1500;
global.OK = 0;
global.ATTACK = 'attack';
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

const remnant = {
    name: 'f1', pos: {x: 25, y: 25, roomName: 'W0N4'},
    room: {name: 'W0N4'},
    memory: {destination: 'E9N9', misc: {waitFor: 4, committedSize: 4, sealed: true, remnantHome: 1}},
    fleeHome() { this._fled = true; return true; },
    recycleCreep() { this._recycled = true; return 0; },
};
const remnantRole = Object.create(Role.prototype);
remnantRole.creep = remnant;
remnantRole.isSquadCommitted = () => true;
remnantRole.syncWave = () => false;
remnantRole.remnantHome = function (c) {
    this._remnant = c;
    return false;
};
remnantRole.offerReuse = function (c) { this._reused = c; return false; };
remnantRole.handleLeader = function () { this._led = true; };
remnantRole.fireSquadCombat = () => {};
remnantRole.holdForWave = () => false;
remnantRole.entryInward = () => false;
remnantRole.applyBreachTarget = () => {};
remnantRole.pickBorderBreachTarget = () => null;

Role.prototype.handleSolo.call(remnantRole);
assert.ok(!remnant._fled, 'a committed waitFor>1 remnant does not fleeHome');
assert.ok(remnantRole._remnant === remnant, 'handleSolo asks remnantHome for that remnant');
assert.ok(!remnantRole._reused, 'a remnantHome body is not parked as an extra');
assert.ok(remnantRole._led, 'an ungrouped remnantHome body is promoted so the engine runs retreat');
assert.ok(remnant.memory.leader && remnant.memory.grouped,
    'the remnant becomes the engine owner');

const patrolLeader = {
    name: 'L',
    room: {name: 'E2N28', hostileCreeps: [], hostileStructures: []},
    pos: {x: 25, y: 25, roomName: 'E2N28'},
    memory: {operation: 'borderPatrol', destination: 'E2N28', colony: 'W0N1'},
    borderPatrol() { this._patrol = true; },
};
const farFollower = {
    name: 'f',
    room: {name: 'E2N26'},
    pos: {x: 25, y: 25, roomName: 'E2N26'},
    memory: {},
};
const together = {
    name: 'g',
    room: {name: 'E2N28'},
    pos: {x: 26, y: 25, roomName: 'E2N28'},
    memory: {},
};
const patrolRole = Object.create(Role.prototype);
patrolRole.creep = patrolLeader;
assert.strictEqual(patrolRole.releaseBorderPatrol(patrolLeader, [patrolLeader, farFollower]), false,
    'a patrol leader in dest with a follower two rooms away stays on the engine');
assert.ok(!patrolLeader._patrol, 'the split patrol does not switch into patrol mode');
assert.strictEqual(patrolRole.releaseBorderPatrol(patrolLeader, [patrolLeader, together]), true,
    'once every grouped body is in dest, patrol mode may own the walk');
assert.ok(patrolLeader._patrol, 'the together patrol switches into patrol mode');

const parked = [];
const idleStub = {
    park(c) {
        parked.push(c.name);
        if (c.ungroupFromSquad) c.ungroupFromSquad();
        c.memory.idleMil = Game.time;
        c.memory.destination = undefined;
        c.memory.operation = undefined;
        c.memory.grouped = undefined;
        c.memory.leader = undefined;
        c.memory.groupLeader = undefined;
        c.memory.squadMembers = undefined;
        const loadout = c.memory.misc && c.memory.misc.loadout;
        c.memory.misc = loadout ? {loadout: loadout} : undefined;
        return true;
    },
    run() {},
};

function loadRoleLive() {
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === ROLE) {
            if (request === 'siegeSquad') return orig.apply(this, arguments);
            if (request === 'spawnIdleMilitary') return idleStub;
            return makeStub();
        }
        return orig.apply(this, arguments);
    };
    delete require.cache[ROLE];
    try { return require(ROLE); } finally { Module._load = orig; }
}
const LiveRole = loadRoleLive();
const shape = require(path.join(ROOT, 'default', 'modules', 'siegeSquad.js'));

function extraBody(spec) {
    const c = {
        id: spec.id,
        name: spec.name,
        my: true,
        spawning: false,
        ticksToLive: 1500,
        pos: {x: spec.x, y: spec.y, roomName: 'W0N3'},
        room: {name: 'W0N3', myCreeps: []},
        memory: {
            role: 'longbowSquad',
            leader: !!spec.leader,
            grouped: true,
            groupLeader: spec.groupLeader,
            squadMembers: spec.squadMembers,
            destination: 'W0N3',
            operation: 'roomDenial',
            colony: 'W0N1',
            initialFormUp: true,
            misc: {
                waitFor: 4,
                committedSize: 4,
                sealed: true,
                formColony: 'W0N1',
                loadout: 'ranged',
            },
        },
        ungroupFromSquad() {
            this.memory.grouped = undefined;
            this.memory.leader = undefined;
            this.memory.groupLeader = undefined;
            this.memory.squadMembers = undefined;
        },
        recycleCreep() { this._recycled = true; return 0; },
        fleeHome() { this._fled = true; return true; },
        hasActiveBodyparts() { return false; },
    };
    return c;
}

{
    const ids = ['X0', 'X1', 'X2', 'X3', 'X4'];
    const creeps = [];
    for (let i = 0; i < 5; i++) {
        creeps.push(extraBody({
            id: ids[i],
            name: 'lsqX' + i,
            leader: i === 0,
            groupLeader: i === 0 ? undefined : 'X0',
            squadMembers: i === 0 ? ['X1', 'X2', 'X3', 'X4'] : undefined,
            x: 20 + i,
            y: 20,
        }));
    }
    const byId = Object.create(null);
    for (let i = 0; i < creeps.length; i++) byId[creeps[i].id] = creeps[i];
    global.Game = {
        time: 5000,
        creeps: Object.create(null),
        rooms: {W0N3: {name: 'W0N3', myCreeps: creeps, hostileCreeps: [], hostileStructures: []}},
        getObjectById: function (id) { return byId[id] || null; },
        map: {getRoomLinearDistance: function () { return 2; }},
    };
    for (let i = 0; i < creeps.length; i++) {
        Game.creeps[creeps[i].name] = creeps[i];
        creeps[i].room = Game.rooms.W0N3;
    }
    shape.sharedWaveCache.time = null;
    shape.sharedWaveCache.list = null;
    parked.length = 0;
    const extraRole = Object.create(LiveRole.prototype);
    extraRole.creep = creeps[0];
    extraRole.room = creeps[0].room;
    extraRole.squad = null;
    const disbanded = extraRole.syncWave(creeps[0]);
    assert.strictEqual(disbanded, false, 'five matching bodies do not disband the kept four');
    assert.ok(parked.indexOf('lsqX4') >= 0, 'the fifth matching body is parked, got ' + parked.join(','));
    assert.ok(creeps[4].memory.idleMil, 'the extra is in the idle military pool');
    assert.ok(!creeps[4].memory.grouped, 'the extra is ungrouped');
    assert.ok(!creeps[4].memory.destination, 'the extra is not still bound to dest');
    assert.ok(!creeps[4]._fled, 'the extra does not fleeHome');
    assert.ok(!creeps[4]._recycled, 'a parkable extra is not recycled');
    const kept = creeps.slice(0, 4);
    for (let i = 0; i < kept.length; i++) {
        assert.ok(kept[i].memory.grouped, kept[i].name + ' stays grouped');
        assert.ok(!kept[i].memory.idleMil, kept[i].name + ' is not parked');
    }
    const leader = kept.filter(function (c) { return c.memory.leader; })[0];
    assert.ok(leader, 'the kept four still have a leader');
    assert.strictEqual((leader.memory.squadMembers || []).length, 3,
        'the kept squad is four bodies, got ' + (leader.memory.squadMembers || []).join(','));
    assert.ok((leader.memory.squadMembers || []).indexOf('X4') < 0,
        'the extra is not on the kept squad list');
}

console.log('squad-leftover-movers-harness: PASS');
