/*
 * Winnable targets, travel cap, wave gap, and safe-mode timing.
 * Run: node test/siege-pick-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const pick = require(path.join(__dirname, '../default/modules/siegePick.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testWinnable() {
    const hps = pick.healHps(2000, 16944, 109000);
    assert(hps === 64 * 48, 'a reserved T3 wave is 64 heal parts, got ' + hps);
    assert(pick.healHps(872, 16944, 109000) === 64 * 36, 'short T3 falls back to a full T2 wave');
    const e37 = {hps: hps, damage: 3 * 600, rampartHP: 1800000};
    assert(pick.winnable(e37) === true, 'three towers and 1.8M ramparts fit a T3 wave');
    const e38 = {hps: hps, damage: 6 * 600, rampartHP: 16700000};
    assert(pick.winnable(e38) === false, 'six towers and 16.7M ramparts do not');
    assert(pick.winnable({hps: hps, damage: 1800, fails: 8}) === false, 'failures raise the heal the next pick needs');
    const cold = {hps: 1920, damage: pick.threatDamage(6, 1400), rampartHP: 1800000};
    assert(pick.winnable(cold) === true, 'a cold planned tile can make a tower-heavy room winnable');
}

function testTravelAndCadence() {
    assert(pick.ORIGIN_CAP === 6 && pick.ARRIVAL_TTL === 1000 && pick.WAVE_GAP === 1500, 'caps match the plan');
    assert(pick.originOk(6, 50) === true, 'six rooms still arrives with TTL 1000+');
    assert(pick.arrivalTtl(6, 50) >= 1000, 'six rooms of a 50-part body is at least 1000 TTL, got ' + pick.arrivalTtl(6, 50));
    assert(pick.originOk(7, 50) === false, 'seven rooms is past the cap');
    assert(pick.waveDue(0, 5000, false) === true, 'the first wave is due');
    assert(pick.waveDue(1000, 2000, false) === false, 'a winning op waits 1500 ticks');
    assert(pick.waveDue(1000, 2000, true) === true, 'a loss sends the next wave early');
    assert(pick.waveDue(1000, 2500, false) === true, '1500 ticks opens the next wave');
}

function testSafeAndIntel() {
    assert(pick.safePlan({safeModeAvailable: 6}, 100) === 'poke', 'charges get a cheap wave');
    assert(pick.safePlan({safemode: 5000}, 100) === 'wait', 'an active safe mode holds the T3 wave');
    assert(pick.safePlan({t3At: 8000}, 100) === 'wait', 'a recorded end time holds the T3 wave');
    assert(pick.safePlan({safeModeAvailable: 0, safemode: 0}, 9000) === 't3', 'no charges means the T3 wave');
    assert(pick.econStale(1000, 7000) === true, 'economy intel older than 5000 ticks is stale');
    assert(pick.econStale(1000, 5000) === false, '5000 ticks is still fresh');
    assert(pick.econStale(0, 9000) === false, 'missing cached time is not treated as stale');
}

function testWiring() {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    assert(read('default/modules/highCommand/hcSiegeBoost.js').indexOf('roomWinnable') !== -1, 'new sieges ask if the squad can win');
    assert(read('default/modules/highCommand/hcCampaign.js').indexOf('focusWave') !== -1, 'focus is re-picked when a wave lands');
    assert(read('default/prototypes/prototype.room.js').indexOf('siegeIntelTicks') !== -1, 'an active siege refreshes intel on a short cadence');
    assert(read('default/prototypes/prototype.room.js').indexOf('safeModeAvailable') !== -1, 'intel stores safe-mode charges');
    assert(read('default/modules/spawning/spawnOperations.js').indexOf("? 6 :") !== -1, 'siege origins cap at 6 rooms');
    assert(read('default/modules/spawning/spawnGlobal.js').indexOf('siegeLaunchPlan') !== -1, 'spawn waits out safe mode and the wave gap');
    assert(read('default/modules/highCommand/hcCombatAdapt.js').indexOf('intel.cached') !== -1, 'stale economy intel adds no score');
}

testWinnable();
testTravelAndCadence();
testSafeAndIntel();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege pick ok');
