'use strict';
// Dojo SB-24: a follower in its leader's room is moved by the squad engine
// only; catchUpRoute must not add a solo walk the same tick (multi-move and
// the bounce back over the arrival exit).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js'), 'utf8');
const i = src.indexOf('catchUpRoute(creep, leader) {');
assert.ok(i > 0, 'catchUpRoute exists');
const body = src.slice(i, i + 1500);
assert.ok(/if \(gap === 0 && creep\.pos\.roomName === leader\.pos\.roomName\) return false;/.test(body), 'same-room follower is left to the engine');
assert.ok(body.indexOf('return false;', body.indexOf('gap === 0')) < body.indexOf('shibMove'), 'guard runs before the solo walk');
assert.ok(/if \(gap === 1\) return false;/.test(body), 'mid-crossing follower is left to the engine');
console.log('catchup-route-harness: PASS');
