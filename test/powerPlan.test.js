/*
 * Node harness for power-bank squad size, far-bank skips, hauler timing,
 * and operator ops. No Screeps globals.
 *
 *   node --test test/powerPlan.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const plan = require('../default/modules/powerPlan');

const LIFE = {
    dpsEach: 25 * 30,
    space: 3,
    creepLife: 1500,
    spawnTicks: 250,
    travelPerRoom: 50,
    exitHop: 1,
    minOnSite: 400,
    maxAttackers: 3,
};

function attackers(extra) {
    return plan.planPowerAttackers(Object.assign({}, LIFE, extra));
}

test('one unboosted attacker finishes a full bank six rooms out', () => {
    // travel (6+1)*50 = 350; mine ceil(2e6/750) = 2667; total 3267.
    assert.equal(attackers({hits: 2000000, ticksLeft: 4500, linear: 6}), 1);
});

test('a tight far bank steps up to two, then three, then refuses', () => {
    assert.equal(attackers({hits: 2000000, ticksLeft: 3200, linear: 12}), 2);
    assert.equal(attackers({hits: 2000000, ticksLeft: 2000, linear: 12}), 3);
    assert.equal(attackers({hits: 2000000, ticksLeft: 1600, linear: 12}), null);
});

test('boosted DPS does not hire the extra attackers', () => {
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 2500, linear: 12, dpsEach: 3000,
    }), 1);
});

test('open tiles cap the squad even when more bodies would finish', () => {
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 2500, linear: 12, space: 1,
    }), null);
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 3200, linear: 12, space: 2,
    }), 2);
});

test('a body that arrives with under 400 ticks is not a squad', () => {
    // (17+1)*50 = 900 travel; 1500-250-900 = 350 on site.
    assert.equal(attackers({hits: 500000, ticksLeft: 5000, linear: 17}), null);
});

test('missing hits, dps, or time does not invent a squad', () => {
    assert.equal(attackers({hits: 0, ticksLeft: 4000, linear: 4}), null);
    assert.equal(attackers({hits: 2000000, ticksLeft: 0, linear: 4}), null);
    assert.equal(attackers({hits: 2000000, ticksLeft: 4000, linear: 4, dpsEach: 0}), null);
});

test('small banks past the highway sweep are skipped; closer ones are not', () => {
    assert.equal(plan.farBankTooSmall(1500, 9), true);
    assert.equal(plan.farBankTooSmall(1999, 12), true);
    assert.equal(plan.farBankTooSmall(2000, 12), false);
    assert.equal(plan.farBankTooSmall(1000, 8), false);
    assert.equal(plan.farBankTooSmall(null, 12), false);
    assert.equal(plan.farBankTooSmall(0, 12), false);
});

test('haulers leave when the live bank will die inside the walk', () => {
    assert.equal(plan.haulersDue(0, 750, 600), true);
    assert.equal(plan.haulersDue(450000, 750, 600), true);
    assert.equal(plan.haulersDue(450001, 750, 600), false);
    assert.equal(plan.haulersDue(100000, 0, 600), false);
});

test('ops stay on the creep until the carry is nearly full', () => {
    assert.equal(plan.shouldDepositOps(899, 1000, 4), false);
    assert.equal(plan.shouldDepositOps(900, 1000, 4), true);
    assert.equal(plan.opsDepositAmount(950, 1000, 4), 450);
    assert.equal(plan.shouldDepositOps(10, 1000, 1), true);
    assert.equal(plan.opsDepositAmount(10, 1000, 1), 10);
    assert.equal(plan.shouldDepositOps(0, 1000, 1), false);
    assert.equal(plan.opsDepositAmount(400, 1000, 4), 0);
});

test('generate ops stops once the room has a reserve and the creep is half full', () => {
    assert.equal(plan.shouldGenerateOps(500, 1000, 2000, 4), false);
    assert.equal(plan.shouldGenerateOps(499, 1000, 2000, 4), true);
    assert.equal(plan.shouldGenerateOps(900, 1000, 0, 4), true);
    assert.equal(plan.shouldGenerateOps(1000, 1000, 0, 4), false);
    assert.equal(plan.shouldGenerateOps(800, 1000, 5000, 1), true);
});

test('operate-tower fires at player threat and at invaders that are not a cleanup', () => {
    assert.equal(plan.operateTowerFires(3, true), true);
    assert.equal(plan.operateTowerFires(4, true), true);
    assert.equal(plan.operateTowerFires(5, false), true);
    assert.equal(plan.operateTowerFires(2, false), true);
    assert.equal(plan.operateTowerFires(2, true), false);
    assert.equal(plan.operateTowerFires(1, false), false);
    assert.equal(plan.operateTowerFires(0, false), false);
});

test('a player fight holds ops and skips the 200-ops power spend', () => {
    assert.equal(plan.threatDefense(3), true);
    assert.equal(plan.threatDefense(5), true);
    assert.equal(plan.threatDefense(2), false);
    assert.equal(plan.opsWithdrawAmount(40, 100), 60);
    assert.equal(plan.opsWithdrawAmount(100, 100), 0);
    assert.equal(plan.opsWithdrawAmount(50, 1000), 150);
    assert.equal(plan.opsWithdrawAmount(200, 1000), 0);
    assert.equal(plan.operatorHoldsRampart(2, 7000, 7000), true);
    assert.equal(plan.operatorHoldsRampart(0, 200, 7000), true);
    assert.equal(plan.operatorHoldsRampart(0, 4000, 7000), false);
    assert.equal(plan.operatorHoldsRampart(1, 7000, 7000), false);
});

test('parking picks an interior rampart off the wall line and out of hostile range', () => {
    const tiles = [
        {id: 'edge', x: 2, y: 25, hits: 1000000, edge: true, wallLine: true},
        {id: 'wall', x: 20, y: 18, hits: 3000000, wallLine: true},
        {id: 'road', x: 25, y: 22, hits: 5000000, road: true},
        {id: 'interior', x: 24, y: 24, hits: 5000000},
        {id: 'hot', x: 30, y: 30, hits: 5000000},
        {id: 'blocked', x: 23, y: 23, hits: 9000000, blocked: true},
    ];
    const pick = plan.pickOperatorRampart(tiles, [{x: 31, y: 31}]);
    assert.equal(pick.id, 'interior');

    const underFire = plan.pickOperatorRampart([
        {id: 'hot', x: 30, y: 30, hits: 5000000},
        {id: 'quiet', x: 22, y: 22, hits: 1000000, wallLine: true},
    ], [{x: 31, y: 31}]);
    assert.equal(underFire.id, 'quiet');
});
