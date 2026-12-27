'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Regression: role speech must not hit creep.say(..., true) every tick unless
// Memory.sayDebug is set. Fails on the old per-tick gate code, passes with
// the stateless publicSay module.

const publicStatusSay = require('../default/modules/publicSay.js');

function fakeCreep() {
    const creep = {memory: {}, says: []};
    creep.say = (text, pub) => {
        creep.says.push({text: text, pub: pub});
    };
    return creep;
}

// Flag off: no say calls and no memory writes, even across many ticks.
global.Game = {time: 100};
global.Memory = {};
const off = fakeCreep();
for (let t = 0; t < 5; t++) {
    global.Game.time = 100 + t;
    publicStatusSay(off, 'Energy!');
    publicStatusSay(off, '🤖');
}
assert.strictEqual(off.says.length, 0, 'flag off: no public say calls');
assert.deepStrictEqual(off.memory, {}, 'flag off: no memory writes');

// Flag on: the call passes through to creep.say as a public say.
global.Memory.sayDebug = true;
const on = fakeCreep();
publicStatusSay(on, 'Haul!');
assert.deepStrictEqual(on.says, [{text: 'Haul!', pub: true}], 'flag on: say passes through');
assert.deepStrictEqual(on.memory, {}, 'flag on: no memory writes');
// Flag on but a creep without say() must not throw (stubbed harnesses).
publicStatusSay({memory: {}}, 'Haul!');
publicStatusSay(null, 'Haul!');
delete global.Memory.sayDebug;

// Static check: the four roles route speech through publicSay, never a
// direct creep.say( call.
const roleDir = path.join(__dirname, '..', 'default', 'roles');
const roleFiles = ['role.drone.js', 'role.hauler.js', 'role.waller.js', 'role.remoteHauler.js'];
for (const file of roleFiles) {
    const src = fs.readFileSync(path.join(roleDir, file), 'utf8');
    assert.ok(!/\.say\(/.test(src), file + ' must not call creep.say directly');
    assert.ok(/require\('publicSay'\)/.test(src), file + ' must require publicSay');
}

console.log('public-say-harness: ok');
