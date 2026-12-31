'use strict';
// Slice 2: membership freeze. adoptDuoIfQuadRemnant is gone. syncWave binds
// a commit's live ids and does not write waitFor. A waitFor:2 leftover in
// dest with a home-walking mate disbands; a dest pair with no mate left stays.
// Run: node test/squad-membership-freeze-harness.js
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

const roleSrc = fs.readFileSync(path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js'), 'utf8');
assert.ok(roleSrc.indexOf('adoptDuoIfQuadRemnant') < 0, 'adoptDuoIfQuadRemnant is deleted');
assert.ok(roleSrc.indexOf('syncWave(creep)') >= 0, 'syncWave is the membership owner');
assert.ok(!/misc\.waitFor = 2/.test(roleSrc), 'combat does not write waitFor=2');

const shape = require(path.join(ROOT, 'default', 'modules', 'siegeSquad.js'));

global.CREEP_LIFE_TIME = 1500;
global.Memory = {};
global.Creep = function Creep() {};
global.log = {a: () => {}};
const noop = function () {};
const makeStub = () => new Proxy({}, {get: (t, p) => (typeof p === 'string' ? noop : undefined)});

const ROLE = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');
function loadRole() {
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === ROLE) {
            if (request === 'siegeSquad') return orig.apply(this, arguments);
            return makeStub();
        }
        return orig.apply(this, arguments);
    };
    delete require.cache[ROLE];
    try { return require(ROLE); } finally { Module._load = orig; }
}
const Role = loadRole();

function room(name) {
    return {name: name, myCreeps: [], hostileCreeps: [], hostileStructures: []};
}

function body(spec) {
    const c = {
        id: spec.id,
        name: spec.name,
        my: true,
        spawning: false,
        pos: {x: spec.x, y: spec.y, roomName: spec.room},
        room: room(spec.room),
        memory: {
            role: 'longbowSquad',
            leader: !!spec.leader,
            grouped: spec.grouped,
            groupLeader: spec.groupLeader,
            squadMembers: spec.squadMembers || (spec.leader ? [] : undefined),
            destination: spec.destination || 'W0N3',
            operation: 'roomDenial',
            colony: 'W0N1',
            initialFormUp: true,
            misc: {
                waitFor: spec.waitFor,
                committedSize: 4,
                sealed: true,
                formColony: 'W0N1',
                stagingRoom: spec.stagingRoom,
                remnantHome: spec.remnantHome,
                loadout: 'ranged',
            },
        },
        fleeHome: function () { this._fled = true; return true; },
        recycleCreep: function () { this._recycled = true; return OK; },
    };
    return c;
}

function boot(creeps) {
    const byId = Object.create(null);
    const rooms = Object.create(null);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        byId[c.id] = c;
        if (!rooms[c.pos.roomName]) rooms[c.pos.roomName] = room(c.pos.roomName);
        c.room = rooms[c.pos.roomName];
        rooms[c.pos.roomName].myCreeps.push(c);
    }
    global.Game = {
        time: 5000,
        creeps: Object.create(null),
        rooms: rooms,
        getObjectById: function (id) { return byId[id] || null; },
        map: {getRoomLinearDistance: function () { return 2; }},
    };
    for (let i = 0; i < creeps.length; i++) Game.creeps[creeps[i].name] = creeps[i];
    shape.sharedWaveCache.time = null;
    shape.sharedWaveCache.list = null;
}

function roleFor(creep) {
    const role = Object.create(Role.prototype);
    role.creep = creep;
    role.room = creep.room;
    role.squad = null;
    return role;
}

// Dojo 1-def jam: dest leftover waitFor:2 plus a home-walking waitFor:4 mate.
{
    const leader = body({
        id: 'L', name: 'lsqA0', leader: true, grouped: true, waitFor: 2,
        x: 12, y: 15, room: 'W0N3', squadMembers: ['A'],
    });
    const destMate = body({
        id: 'A', name: 'lsqA1', grouped: true, groupLeader: 'L', waitFor: 2,
        x: 13, y: 15, room: 'W0N3',
    });
    const homeMate = body({
        id: 'B', name: 'lsqA2', waitFor: 4, x: 25, y: 25, room: 'W0N1',
    });
    boot([leader, destMate, homeMate]);
    const role = roleFor(leader);
    const disbanded = role.syncWave(leader);
    assert.strictEqual(disbanded, true, 'the leftover dest pair with a home mate disbands');
    assert.strictEqual(leader.memory.misc.waitFor, 2, 'syncWave does not rewrite leftover waitFor');
    assert.strictEqual(homeMate.memory.misc.waitFor, 4, 'the home mate waitFor is not shrunk');
    assert.ok(leader.memory.misc.remnantHome, 'the dest leader is a remnantHome request');
    assert.ok(destMate.memory.misc.remnantHome, 'the dest mate is a remnantHome request');
    assert.ok(homeMate.memory.misc.remnantHome, 'the home-walking mate is a remnantHome request');
    assert.strictEqual(leader.memory.misc.intent, 'retreat', 'the dest leftover retreats, it does not jam');
    assert.strictEqual(destMate.memory.misc.intent, 'retreat', 'both dest leftovers retreat');
    assert.ok((leader.memory.squadMembers || []).indexOf('B') >= 0
        || (leader.memory.squadMembers || []).indexOf(homeMate.id) >= 0,
        'the home-walking mate is back on the commit list');
    const solo = roleFor(homeMate);
    homeMate._fled = false;
    Role.prototype.handleSolo.call(solo);
    assert.ok(!homeMate._fled, 'a live wave mate does not fleeHome');
}

// 0-def chip: two live in dest, no home-walking mate, waitFor stays 4.
{
    const leader = body({
        id: 'L2', name: 'lsqB0', leader: true, grouped: true, waitFor: 4,
        x: 20, y: 20, room: 'W0N3', squadMembers: ['C'],
    });
    const mate = body({
        id: 'C', name: 'lsqB1', grouped: true, groupLeader: 'L2', waitFor: 4,
        x: 21, y: 20, room: 'W0N3',
    });
    boot([leader, mate]);
    const role = roleFor(leader);
    const disbanded = role.syncWave(leader);
    assert.strictEqual(disbanded, false, 'a dest pair with no mate left does not disband');
    assert.strictEqual(leader.memory.misc.waitFor, 4, 'waitFor stays the commit size');
    assert.ok(!leader.memory.misc.remnantHome, 'the dest pair is not remnantHome');
    assert.ok(role.canFightAsDuo(leader), 'the dest pair still chips as a duo');
}

// Spawned duo: committedSize 2 does not disband outside dest.
{
    const leader = body({
        id: 'D0', name: 'lsqC0', leader: true, grouped: true, waitFor: 2,
        x: 20, y: 20, room: 'W0N2', squadMembers: ['D1'],
    });
    leader.memory.misc.committedSize = 2;
    const mate = body({
        id: 'D1', name: 'lsqC1', grouped: true, groupLeader: 'D0', waitFor: 2,
        x: 20, y: 21, room: 'W0N2',
    });
    mate.memory.misc.committedSize = 2;
    boot([leader, mate]);
    const role = roleFor(leader);
    assert.strictEqual(role.syncWave(leader), false, 'a spawned duo does not disband');
    assert.ok(!leader.memory.misc.remnantHome, 'the spawned duo is not remnantHome');
}

// qbf: a committed full quad in staging W0N3, dest W0N4, must not remnant/retreat.
// A leftover remnantHome from a room-transfer tick must not latch.
{
    const ids = ['Q0', 'Q1', 'Q2', 'Q3'];
    const spots = [{x: 26, y: 46}, {x: 25, y: 46}, {x: 26, y: 47}, {x: 25, y: 47}];
    const creeps = [];
    for (let i = 0; i < 4; i++) {
        const c = body({
            id: ids[i], name: 'lsqQ' + i, waitFor: 4,
            leader: i === 0, grouped: true,
            groupLeader: i === 0 ? undefined : 'Q0',
            squadMembers: i === 0 ? ['Q1', 'Q2', 'Q3'] : undefined,
            destination: 'W0N4', stagingRoom: 'W0N3', remnantHome: 1,
            x: spots[i].x, y: spots[i].y, room: 'W0N3',
        });
        c.memory.misc.intent = 'retreat';
        c.memory.retreating = true;
        creeps.push(c);
    }
    boot(creeps);
    const role = roleFor(creeps[0]);
    assert.strictEqual(role.syncWave(creeps[0]), false,
        'a full quad in staging does not disband');
    for (let i = 0; i < 4; i++) {
        assert.ok(!creeps[i].memory.misc.remnantHome,
            creeps[i].name + ' is not remnantHome');
        assert.ok(creeps[i].memory.misc.intent !== 'retreat',
            creeps[i].name + ' is not held in retreat');
    }
}

console.log('squad-membership-freeze-harness: PASS');
