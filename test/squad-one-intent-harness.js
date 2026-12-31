'use strict';
// Dojo SB-24 r17: one engine intent per squad body. A follower inland on the
// arrival edge (one multi-move per crossing, seed 1) and a traffic yield on a
// finished forming body (move-stuck / multi-move on seeds 2/7/9/10) were
// second writers. The leftover-claim skip must not freeze a sealed wave
// (seed 10 squad-still).
// r18: vacate/boost shibMove plus assemble file:move / hold cancelOrder while
// waitFor was still filling (default/s1/s2/s7/s9). The engine stays off that
// body until the roster is complete, the claim is closed, and it has not
// already moved this tick.
// Run: node test/squad-one-intent-harness.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const role = fs.readFileSync(path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js'), 'utf8');
const engineSrc = fs.readFileSync(path.join(__dirname, '..', 'default', 'modules', 'squadEngine.js'), 'utf8');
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

const catchUpAt = role.indexOf('catchUpRoute(creep, leader)');
assert.ok(catchUpAt >= 0, 'catchUpRoute exists');
const catchUp = role.slice(catchUpAt, catchUpAt + 400);
assert.ok(catchUp.indexOf('return false') >= 0, 'catchUpRoute gives the tick to the engine');
assert.ok(catchUp.indexOf('.shibMove') < 0,
    'catchUpRoute does not issue a follower walk beside the engine');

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

assert.strictEqual(shape.engineIssueBlocked({
    waveOpen: false, committed: false, waitFor: 4, live: 3,
}), true, 'an incomplete waitFor wave leaves vacate/boost as the only mover');
assert.strictEqual(shape.engineIssueBlocked({
    waveOpen: false, committed: false, waitFor: 4, live: 4,
}), false, 'a full boosted roster is the engine\'s to assemble');
assert.strictEqual(shape.engineIssueBlocked({
    waveOpen: false, committed: true, waitFor: 4, live: 3,
}), false, 'a committed remnant below waitFor still gets the engine');
assert.strictEqual(shape.engineIssueBlocked({
    waveOpen: true, committed: false, waitFor: 4, live: 4,
}), true, 'an open claim still owns the lab walk');
assert.strictEqual(shape.engineIssueBlocked({
    waveOpen: false, committed: false, waitFor: 4, live: 4, movedTick: 538, now: 538,
}), true, 'a vacate/boost walk already issued this tick is not a second file:move');

const wrappedThenFile = [
    {via: 'move', nested: true, rc: 0},
    {via: 'shibMove', nested: false, rc: 0},
    {via: 'move', nested: false, rc: 0},
];
assert.strictEqual(shape.engineIntentCount(wrappedThenFile), 2,
    'creep:move inside shibMove plus file:move is the r18 multi-move pair');
assert.ok(shape.engineIssueBlocked({movedTick: 1, now: 1}),
    'stamping _movedThisTick drops that second file:move');

const issueLoop = engineSrc.slice(engineSrc.indexOf('const issuedSteps = []'),
    engineSrc.indexOf('body.creep._moveReason = (intent && (intent.reason || intent.action))'));
assert.ok(issueLoop.indexOf('engineIssueBlocked') >= 0,
    'the issue loop uses engineIssueBlocked so incoming/vacate and file:move cannot stack');
assert.ok(!/cancelOrder\('move'\)/.test(issueLoop),
    'a hold does not cancelOrder a same-tick vacate/boost walk (r18 move-stuck)');

assert.ok(role.indexOf('if (this.vacateBoostPad(this.creep)) return true;') >= 0,
    'housekeeping does not fall through to the engine after a pad vacate');
assert.ok(role.indexOf('creep._movedThisTick = Game.time') >= 0,
    'an applied engine intent stamps _movedThisTick so issueOne cannot add file:move');

console.log('squad-one-intent-harness: PASS');
