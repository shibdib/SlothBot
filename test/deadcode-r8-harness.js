/*
 * Dead-code R8 guard. Confirms two unreferenced internal helpers stay removed
 * and that the live evac / home-defense exports still behave.
 * No Screeps VM. Run: node test/deadcode-r8-harness.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BREACH_SRC = path.join(ROOT, 'default/modules/module.breachEvac.js');
const HOME_SRC = path.join(ROOT, 'default/modules/module.homeDefense.js');

function read(file) {
    return fs.readFileSync(file, 'utf8');
}

function testSendCargoRemoved() {
    const src = read(BREACH_SRC);
    assert.strictEqual(src.indexOf('sendCargo'), -1, 'sendCargo is gone from module.breachEvac.js');
    assert.strictEqual(src.indexOf('destCandidates'), -1, 'destCandidates (only used by sendCargo) is gone');
    const breach = require(BREACH_SRC);
    assert.strictEqual(typeof breach.clampToFee, 'function', 'clampToFee stays: overmind-gaps-harness still uses it');
}

function testOtherHarnessesStillPass() {
    const files = ['room-evacuate-harness.js', 'home-defense-harness.js'];
    for (let i = 0; i < files.length; i++) {
        const run = require('child_process').spawnSync(process.execPath, [path.join(__dirname, files[i])], {encoding: 'utf8'});
        assert.strictEqual(run.status, 0, files[i] + ' still passes: ' + (run.stderr || run.stdout));
    }
}

function testStandableRampartRemoved() {
    const src = read(HOME_SRC);
    assert.strictEqual(src.indexOf('standableRampart'), -1, 'standableRampart is gone from module.homeDefense.js');
}

function testLiveBreachExports() {
    const breach = require(BREACH_SRC);
    assert.strictEqual(typeof breach.pickCargo, 'function', 'pickCargo still exported');
    assert.strictEqual(typeof breach.pickStorageCargo, 'function', 'pickStorageCargo still exported');
    assert.strictEqual(typeof breach.driveLoad, 'function', 'driveLoad still exported');
    const cargo = breach.pickCargo({H: 800, energy: 0}, 0, 0, 0, 5000, 10000);
    assert.ok(cargo && cargo.resource === 'H' && cargo.amount === 800, 'pickCargo still ships the mineral pile');
}

function testLiveHomeDefenseExports() {
    const hd = require(HOME_SRC);
    assert.strictEqual(typeof hd.selectRampartStation, 'function', 'selectRampartStation still exported');
    assert.strictEqual(typeof hd.stationForCreep, 'function', 'stationForCreep still exported');
    const plan = hd.homeSpawnPlan({hostiles: [], hold: false});
    assert.strictEqual(plan.count, 0, 'a quiet room still queues no defender');
}

function main() {
    testSendCargoRemoved();
    testStandableRampartRemoved();
    testLiveBreachExports();
    testLiveHomeDefenseExports();
    testOtherHarnessesStillPass();
    console.log('deadcode-r8-harness: ok');
}

main();
