'use strict';
/**
 * Rebuild escort: a cheap solo longbow is the assignment probe (so DENIAL
 * does not starve it), skips the DENIAL origin gate, and queues ahead of
 * drones. Drones wait for that escort when the dest is harassed.
 *
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/rebuild-escort-harness.js
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

require('./screeps-resolve');

const ROOT = path.join(__dirname, '..');
const hd = require(path.join(ROOT, 'default', 'modules', 'module.homeDefense.js'));

function extractFn(src, name) {
    const start = src.indexOf('function ' + name);
    assert.ok(start >= 0, name + ' is defined');
    const end = src.indexOf('\n}\n', start);
    assert.ok(end > start, name + ' body ends');
    return new Function(src.slice(start, end + 3) + 'return ' + name + ';')();
}

function testAssignmentProbe() {
    const ops = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnOperations.js'), 'utf8');
    const probe = extractFn(ops, 'rebuildAssignmentProbe');
    const drone = {role: 'drone', destination: 'E1N1'};
    const solo = {role: 'longbow', destination: 'E1N1'};
    const duo = {role: 'longbowSquad', destination: 'E1N1', misc: {waitFor: 2}};
    assert.strictEqual(probe(drone, solo), solo, 'solo escort beats the drone as the assignment probe');
    assert.strictEqual(probe(drone, duo), drone,
        'a duo/quad still yields to drones so a failed combat body cannot starve them');
    assert.strictEqual(probe(undefined, solo), solo, 'solo escort assigns when no drone is queued');
    assert.strictEqual(probe(drone, undefined), drone, 'drones still probe a quiet rebuild');
    assert.ok(/rebuildSoloEscort/.test(ops), 'evaluateAssignmentCandidate names rebuildSoloEscort');
    assert.ok(/!rebuildSoloEscort/.test(ops), 'solo escort skips the DENIAL origin gate');
}

function testQueueAndWait() {
    const sg = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnGlobal.js'), 'utf8');
    assert.ok(/Math\.min\(priority \+ 1, rebuildPriority\) - 0\.5/.test(sg),
        'rebuild escort queues 0.5 ahead of the drones');
    const start = sg.indexOf('function rebuildGuardPlan');
    const end = sg.indexOf('\nfunction ', start + 10);
    const fn = sg.slice(start, end > start ? end : start + 900);
    assert.ok(/n <= 1 && hostile < 500/.test(fn), 'a single unboosted harasser is a solo, not a waitFor-2 jam');
    assert.ok(/waitFor: 1/.test(fn), 'rebuildGuardPlan still returns a solo longbow');
    const drone = fs.readFileSync(path.join(ROOT, 'default/roles/role.drone.js'), 'utf8');
    assert.ok(/rebuildWaitForGuard\(this\.creep\.memory\.destination\)/.test(drone),
        'rebuild drones wait for the escort before walking in');
    assert.ok(/waitOffSpawnForEscort\(this\.creep\)/.test(drone),
        'waiting drones walk off the spawn apron toward the dest exit, not the hub');
    assert.ok(!/destination === this\.room\.name && rebuildDronesShouldFlee[\s\S]{0,200}goToHub/.test(drone),
        'in-room rebuild drones do not walk home and jam the escort spawn');
    assert.ok(/REBUILD_HOSTILE_RANGE = 8/.test(drone),
        'rebuild drones flee at range 8, outside ranged shot');
    assert.ok(/if \(rebuildWaitForGuard\(key\)\) clearOpQueueRole\('drone', key\)/.test(sg),
        'do not spawn more drones while the rebuild is waiting for an escort');
}

function testWaitView() {
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: true, armedHostiles: 1, escortPresent: false, threatLevel: 1, hostilePower: 200,
    }), true, 'harassed visible rebuild waits');
}

testAssignmentProbe();
testQueueAndWait();
testWaitView();
console.log('rebuild-escort-harness: ok');
