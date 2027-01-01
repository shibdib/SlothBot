'use strict';
// Regression: remoteResponsePlan forced a squad for any player, escalated, or
// level-3 armed response, and ignored boost-aware damage. A response that one
// longbow can hold must be a solo. A wave beyond one duo must be a quad.
const assert = require('assert');
const path = require('path');
const hd = require(path.join(__dirname, '..', 'default', 'modules', 'module.homeDefense.js'));

const base = {armed: true, soloPower: 300, existingCreeps: 0, ttl: 0};
function plan(extra) {
    return hd.remoteResponsePlan(Object.assign({}, base, extra));
}

// Small player response: one attack part, well inside solo power.
assert.strictEqual(
    plan({player: true, threatLevel: 3, hostilePower: 90, parts: {attack: 1}}).queue,
    'solo',
    'a small player response is a solo'
);

// Escalation alone does not mean a minimum squad.
assert.strictEqual(
    plan({escalate: true, hostilePower: 50, parts: {attack: 1}}).queue,
    'solo',
    'an escalated lone invader is a solo'
);

// Boost-aware DPS above one solo's margin must size a squad, even when the
// raw power is low.
assert.strictEqual(
    plan({hostilePower: 100, hostileDps: 400, parts: {attack: 1}}).queue,
    'squad',
    'boost-aware DPS above solo margin is a squad'
);

// A large healed wave beyond one duo is a quad.
assert.strictEqual(
    plan({hostilePower: 900, parts: {attack: 10, heal: 6}}).queue,
    'quad',
    'a large healed wave is a quad'
);

console.log('remote-response-solo-regression: ok');
