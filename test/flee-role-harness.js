'use strict';
/*
 * Harness: ensureCreepRole recovers temporary/unknown roles such as '_flee'.
 * Run: node test/flee-role-harness.js   (exit 0 = pass)
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

// Role modules that exist on this fixture. Anything else has no module.
const known = {
    drone: function Drone() {},
    hauler: function Hauler() {},
    scout: function Scout() {},
};
const logs = [];

global.Creep = function Creep() {};
global.Game = {time: 100, creeps: {}, rooms: {}};
global.Memory = {creeps: {}};
global.ROLE_CACHE = {};
global.loadRole = function (role) {
    return known[role] || null;
};
global.log = {
    e: (msg) => logs.push(String(msg)),
    a: () => {},
    d: () => {},
};

// Bare-name requires inside prototype.creep.js. Only milCpu is used at load time.
const stubs = {
    milCpu: {
        tickBag: () => ({}),
        memoTick: (bag, key, tick, fn) => fn(),
        parkEarlyExit: () => true,
    },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (request.startsWith('.') || path.isAbsolute(request)) return origLoad.call(this, request, ...rest);
    try {
        return origLoad.call(this, request, ...rest);
    } catch (e) {
        return {};
    }
};

require(path.join(__dirname, '../default/prototypes/prototype.creep.js'));

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.message));
    }
}

function makeCreep(name, memory) {
    return {name: name, memory: memory, room: {name: 'W1N1'}, pos: null};
}

function ensure(creep) {
    return Creep.prototype.ensureCreepRole.call(creep);
}

check('_flee with oldRole restores oldRole', () => {
    const c = makeCreep('xyz1', {role: '_flee', oldRole: 'drone'});
    assert.strictEqual(ensure(c), 'drone');
    assert.strictEqual(c.memory.role, 'drone');
});

check('_flee without oldRole recovers from name prefix', () => {
    const c = makeCreep('hau42', {role: '_flee'});
    assert.strictEqual(ensure(c), 'hauler');
    assert.strictEqual(c.memory.role, 'hauler');
});

check('_flee with unloadable oldRole falls back to name prefix', () => {
    const c = makeCreep('dro7', {role: '_flee', oldRole: 'noSuchRole'});
    assert.strictEqual(ensure(c), 'drone');
    assert.strictEqual(c.memory.role, 'drone');
});

check('unrecoverable _flee leaves role and logs once per window', () => {
    logs.length = 0;
    Game.time = 200;
    const c = makeCreep('abc1', {role: '_flee'});
    assert.strictEqual(ensure(c), '_flee');
    Game.time = 201;
    ensure(c);
    Game.time = 250;
    ensure(c);
    assert.strictEqual(logs.length, 1, 'throttled to one log in the window');
    Game.time = 300;
    ensure(c);
    assert.strictEqual(logs.length, 2, 'logs again after the window');
});

check('military unrecoverable role is not throttled', () => {
    logs.length = 0;
    Game.time = 400;
    const c = makeCreep('mil1', {role: '_flee', military: true});
    ensure(c);
    Game.time = 401;
    ensure(c);
    assert.strictEqual(logs.length, 2);
});

check('valid role unchanged and silent', () => {
    logs.length = 0;
    Game.time = 500;
    const c = makeCreep('hau9', {role: 'hauler', oldRole: 'drone'});
    assert.strictEqual(ensure(c), 'hauler');
    assert.strictEqual(c.memory.role, 'hauler');
    assert.strictEqual(logs.length, 0);
});

if (failed) {
    console.log('FAILED ' + failed);
    process.exit(1);
}
console.log('ALL PASS');
process.exit(0);
