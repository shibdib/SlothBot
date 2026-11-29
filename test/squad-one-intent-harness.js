'use strict';
// Dojo SB-24 r17: one engine intent per squad body. A follower inland on the
// arrival edge (one multi-move per crossing, seed 1) and a traffic yield on a
// finished forming body (move-stuck / multi-move on seeds 2/7/9/10) were
// second writers. The leftover-claim skip must not freeze a sealed wave
// (seed 10 squad-still).
// Run: node test/squad-one-intent-harness.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const role = fs.readFileSync(path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js'), 'utf8');
const shape = require(path.join(__dirname, '..', 'default', 'modules', 'siegeSquad.js'));

function sliceFn(src, name) {
    const i = src.indexOf(name + '(creep) {');
    assert.ok(i > 0, name + ' exists');
    let j = i + 1;
    let depth = 0;
    let started = false;
    for (; j < src.length && j < i + 2000; j++) {
        if (src[j] === '{') { depth++; started = true; }
        else if (src[j] === '}') {
            depth--;
            if (started && depth === 0) return src.slice(i, j + 1);
        }
    }
    return src.slice(i, i + 1200);
}

const hold = sliceFn(role, 'holdInsideTarget');
assert.ok(hold.indexOf('return false') >= 0, 'holdInsideTarget gives the tick to the engine');
assert.ok(hold.indexOf('this.moveOpen') < 0 && hold.indexOf('.shibMove') < 0,
    'holdInsideTarget does not issue a follower inland (r17 s1: one multi-move per crossing)');

const steer = sliceFn(role, 'steerOffSideEdge');
assert.ok(steer.indexOf('return false') >= 0, 'steerOffSideEdge gives the tick to the engine');
assert.ok(steer.indexOf('this.moveOpen') < 0 && steer.indexOf('.shibMove') < 0,
    'steerOffSideEdge does not issue a follower walk beside the engine');

const boostGate = role.slice(role.indexOf('const boosting = this.creep.tryToBoost();'),
    role.indexOf('if (this.housekeeping())'));
assert.ok(/creepBoostOpen\(this\.creep\) && !this\.isSquadCommitted/.test(boostGate),
    'a leftover open claim does not skip the engine on a sealed wave');
assert.ok(boostGate.indexOf('if (boosting) {') >= 0,
    'an actual boost walk still owns the tick');

const dropped = [
    {via: 'move', nested: false, rc: 0},
    {via: 'move', nested: false, rc: 0, later: 1},
];
assert.strictEqual(shape.engineIntentCount(dropped), 1,
    'a wrapper-dropped later call is not a second engine intent');
assert.strictEqual(shape.dojoFault({kind: 'multi', count: shape.engineIntentCount(dropped)}), '',
    'one real move plus a dropped later call is not multi-move');
assert.strictEqual(shape.engineIntent('move', false, 0, 1), false,
    'engineIntent ignores later=1');

console.log('squad-one-intent-harness: PASS');
