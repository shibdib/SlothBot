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
    const start = sg.indexOf("case 'rebuild'");
    const next = sg.indexOf("case '", start + 10);
    const rebuildCase = sg.slice(start, next > start ? next : start + 2500);
    assert.ok((rebuildCase.match(/rebuildGuardPlan\(key\)/g) || []).length >= 2,
        'safe and unsafe rebuild paths both use rebuildGuardPlan (solo for a small harasser)');
    assert.ok(!/queueRebuildSquad\(key, priority, plan\)/.test(rebuildCase),
        'unsafe rebuild escort uses the same -0.5 priority as the safe path, not raw priority');
    const gnStart = sg.indexOf('function rebuildGuardPlan');
    const gnEnd = sg.indexOf('\nfunction ', gnStart + 10);
    const fn = sg.slice(gnStart, gnEnd > gnStart ? gnEnd : gnStart + 900);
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
    const build = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnBuild.js'), 'utf8');
    assert.ok(/i\.operation === 'rebuild'/.test(build) && /i\.operation === 'preTerm'/.test(build),
        'a queued rebuild or preTerm escort skips the 5-tick spawn throttle');
}

function testEscortSortRank() {
    const sq = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'), 'utf8');
    assert.ok(/function rebuildEscortOutranksHarvest/.test(sq),
        'spawnQueue names the rebuild-vs-harvest rank');
    assert.ok(/if \(rebuildEscortOutranksHarvest\(item\)\) return \(PRIORITIES\.stationaryHarvester \|\| 1\) - 0\.5/.test(sq),
        'rebuild escort returns 0.5 before destOp *6 and the Math.max(1) floor');
    const rank = extractFn(sq, 'rebuildEscortOutranksHarvest');
    assert.strictEqual(rank({operation: 'rebuild', role: 'longbow'}), true,
        'a solo rebuild longbow outranks harvest');
    assert.strictEqual(rank({operation: 'rebuild', role: 'longbowSquad'}), true,
        'a rebuild longbowSquad also outranks harvest');
    assert.strictEqual(rank({operation: 'homeDefense', role: 'longbow'}), false,
        'in-room homeDefense is not this rank helper');
    assert.strictEqual(rank({operation: 'preTerm', role: 'longbow'}), true,
        'the t27 preTerm longbow outranks harvest the same way');
    assert.strictEqual(rank({role: 'stationaryHarvester', priority: 1}), false,
        'a harvester is not a rebuild escort');
}

function testBunkerEscortSpawnPath() {
    const sg = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnGlobal.js'), 'utf8');
    const gnStart = sg.indexOf('function rebuildNeedsGuard');
    const gnEnd = sg.indexOf('\nfunction ', gnStart + 10);
    const fn = sg.slice(gnStart, gnEnd > gnStart ? gnEnd : gnStart + 400);
    assert.ok(/if \(rebuildWaitForGuard\(roomName\)\) return true/.test(fn),
        'a visible armed harasser is a rebuild guard job even when threatLevel is 0');

    const sq = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'), 'utf8');
    assert.ok(/const babyGuard = rebuildEscortOutranksHarvest\(creep\)/.test(sq),
        'recovery does not drop a rebuild/preTerm longbow from the room queue');

    const ops = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnOperations.js'), 'utf8');
    assert.ok(/function isBabyRoomGuard/.test(ops), 'considerGlobalEntry names baby-room guards');
    assert.ok(/creepInfo && creepInfo.operation === 'preTerm'/.test(ops),
        'preTerm longbows assign as rebuild escorts');
    assert.ok(/rebuildSoloEscortEarly/.test(ops),
        'recovery does not null the rebuild/preTerm assignment candidate');

    const body = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyMilitary.js'), 'utf8');
    const start = body.indexOf('function buildLongbowFamily');
    const family = body.slice(start, start + 1800);
    assert.ok(/escortOp === 'rebuild' \|\| escortOp === 'preTerm'/.test(family),
        'solo rebuild/preTerm longbows use a compact body');
    assert.ok(/work: 5, rangedAttack: 5, move: 5, heal: 1/.test(family),
        'compact escort is 5W5RA5M1H (16 parts, 48 ticks)');

    const build = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnBuild.js'), 'utf8');
    assert.ok(/i\.operation === 'preTerm'/.test(build),
        'a queued preTerm guard skips the 5-tick spawn throttle with rebuild');

    const hub = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnHub.js'), 'utf8');
    const dirFn = hub.slice(hub.indexOf('function spawnDirectionsForRole'),
        hub.indexOf('\n/**', hub.indexOf('function spawnDirectionsForRole')));
    assert.ok(/ALL_SPAWN_DIRS\.filter\(d => d !== hubDir\)/.test(dirFn),
        'walker spawn dirs exclude the hub pocket');
    assert.ok(!/hubLink/.test(dirFn),
        'hub exclusion does not wait for hubLink — the pocket is boxed before the link binds');
}

function testWaitView() {
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: true, armedHostiles: 1, escortPresent: false, threatLevel: 1, hostilePower: 200,
    }), true, 'harassed visible rebuild waits');
}

testAssignmentProbe();
testQueueAndWait();
testEscortSortRank();
testWaitView();
testBunkerEscortSpawnPath();
console.log('rebuild-escort-harness: ok');
