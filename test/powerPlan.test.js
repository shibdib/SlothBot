/*
 * Node harness for power-bank squad size, far-bank skips, hauler timing,
 * and operator ops. No Screeps globals.
 *
 *   node --test test/powerPlan.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const plan = require('../default/modules/powerPlan');

test('a gone bank completes the op only when power is on the ground', () => {
    assert.equal(plan.powerBankGoneOutcome(true), 'complete');
    assert.equal(plan.powerBankGoneOutcome(false), 'end');
    assert.equal(plan.powerBankGoneOutcome(0), 'end');
});

test('only a power op counts as alive', () => {
    assert.equal(plan.powerOpAlive(undefined), false);
    assert.equal(plan.powerOpAlive({type: 'commodity'}), false);
    assert.equal(plan.powerOpAlive({type: 'power'}), true);
});

test('planning boost multiplier is 1 unless a real reservation above 1 is passed', () => {
    assert.equal(plan.powerPlanBoostMult(undefined), 1);
    assert.equal(plan.powerPlanBoostMult(0), 1);
    assert.equal(plan.powerPlanBoostMult(1), 1);
    assert.equal(plan.powerPlanBoostMult(4), 4);
});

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

test('a full bank six rooms out needs one unboosted attacker (relay waves overlap)', () => {
    // travel (6+1)*50 = 350; onSite 1500-250-350 = 900 >= 400.
    // n=1: mine 2667, calendar 250+350+2667 = 3267, x1.2 = 3921 <= 4500.
    assert.equal(attackers({hits: 2000000, ticksLeft: 4500, linear: 6}), 1);
    const opts = Object.assign({}, LIFE, {hits: 2000000, linear: 6});
    assert.equal(plan.powerCalendarTicks(opts, 1), 3921);
});

test('n=1 with a relay still finishes inside the decay under the overlap calendar', () => {
    // onSite 900 < mine 2667, so one attacker needs relays, but the overlap
    // calendar charges spawn + travel once: 3921 <= 4500.
    const opts = Object.assign({}, LIFE, {hits: 2000000, linear: 6, ticksLeft: 4500});
    assert.ok(opts.creepLife - opts.spawnTicks - (opts.linear + opts.exitHop) * opts.travelPerRoom < 2667);
    assert.ok(plan.powerCalendarTicks(opts, 1) <= opts.ticksLeft);
    assert.equal(plan.planPowerAttackers(opts), 1);
});

test('two or three attackers are hired only when one misses the decay', () => {
    // linear 6: n=1 3921, n=2 (mine 1334) = ceil(1934*1.2) = 2321, n=3 (mine 889) = ceil(1489*1.2) = 1787.
    const base = {hits: 2000000, linear: 6};
    assert.equal(attackers(Object.assign({ticksLeft: 3921}, base)), 1);
    assert.equal(attackers(Object.assign({ticksLeft: 3920}, base)), 2);
    assert.equal(attackers(Object.assign({ticksLeft: 2321}, base)), 2);
    assert.equal(attackers(Object.assign({ticksLeft: 2320}, base)), 3);
    assert.equal(attackers(Object.assign({ticksLeft: 1787}, base)), 3);
    assert.equal(attackers(Object.assign({ticksLeft: 1786}, base)), null);
});

test('a tight far bank steps up to two, then three, then refuses', () => {
    // linear 12: travel 650, onSite 600, spawn+travel 900.
    // n=1: mine 2667, calendar 3567, x1.2 = 4281.
    // n=2: mine 1334, calendar 2234, x1.2 = 2681.
    // n=3: mine 889, calendar 1789, x1.2 = 2147.
    assert.equal(attackers({hits: 2000000, ticksLeft: 5000, linear: 12}), 1);
    assert.equal(attackers({hits: 2000000, ticksLeft: 4000, linear: 12}), 2);
    assert.equal(attackers({hits: 2000000, ticksLeft: 2500, linear: 12}), 3);
    assert.equal(attackers({hits: 2000000, ticksLeft: 2000, linear: 12}), null);
});

test('boosted DPS fits one attacker where unboosted needs three', () => {
    // dps 3000: mine 667, calendar 900+667 = 1567, x1.2 = 1881 <= 2500.
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 2500, linear: 12, dpsEach: 3000,
    }), 1);
    assert.equal(attackers({hits: 2000000, ticksLeft: 2500, linear: 12}), 3);
});

test('open tiles cap the squad even when more bodies would finish', () => {
    // linear 12: n=1 4281, n=2 2681, n=3 2147.
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 4000, linear: 12, space: 1,
    }), null);
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 4000, linear: 12, space: 2,
    }), 2);
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 2500, linear: 12, space: 2,
    }), null);
    assert.equal(attackers({
        hits: 2000000, ticksLeft: 2500, linear: 12, space: 3,
    }), 3);
});

test('E32S20: one attacker misses a tight decay, so hire two', () => {
    // linear 3: travel 200, onSite 1050. n=1: mine 2667,
    // calendar 250+200+2667 = 3117, x1.2 = 3741 > 3500.
    // n=2: mine 1334, calendar 250+200+1334 = 1784, x1.2 = 2141 <= 3500.
    const opts = Object.assign({}, LIFE, {hits: 2000000, linear: 3, ticksLeft: 3500, dpsEach: 750});
    assert.equal(plan.powerCalendarTicks(opts, 1), 3741);
    assert.equal(plan.powerCalendarTicks(opts, 2), 2141);
    assert.equal(plan.planPowerAttackers(opts), 2);
});

test('calendar is Infinity when a body would arrive under minOnSite or inputs are invalid', () => {
    // linear 17: travel 900, onSite 350 < 400.
    const far = Object.assign({}, LIFE, {hits: 500000, linear: 17});
    assert.equal(plan.powerCalendarTicks(far, 1), Infinity);
    const near = Object.assign({}, LIFE, {hits: 2000000, linear: 3});
    assert.equal(plan.powerCalendarTicks(Object.assign({}, near, {hits: 0}), 1), Infinity);
    assert.equal(plan.powerCalendarTicks(Object.assign({}, near, {dpsEach: 0}), 1), Infinity);
    assert.equal(plan.powerCalendarTicks(near, 0), Infinity);
});

test('margin 1 reproduces the unpadded calendar', () => {
    const opts = Object.assign({}, LIFE, {hits: 2000000, linear: 3, margin: 1});
    assert.equal(plan.powerCalendarTicks(opts, 1), 3117);
    assert.equal(plan.powerCalendarTicks(opts, 2), 1784);
    assert.equal(plan.POWER_PLAN_MARGIN, 1.2);
    // Unpadded, one attacker just fits 3117 ticks; padded it does not.
    assert.equal(plan.planPowerAttackers(Object.assign({}, opts, {ticksLeft: 3117})), 1);
    assert.equal(plan.planPowerAttackers(Object.assign({}, opts, {ticksLeft: 3117, margin: undefined})), 2);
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

function grid(openList) {
    const open = new Set(openList);
    return (x, y) => open.has(`${x},${y}`);
}

function allOpen() {
    return () => true;
}

test('one open tile around the bank is one seat, and it needs the relay calendar', () => {
    const isWalkable = grid(['25,24', '24,23', '25,23', '26,23']);
    assert.equal(plan.powerSeatCapacity(25, 25, isWalkable, 3, 2), 1);
    // n=1 needs 3741 ticks (see the E32S20 test); 3500 is too few, 4000 fits.
    assert.equal(plan.planPowerAttackers(Object.assign({}, LIFE, {
        space: 1, hits: 2000000, linear: 3, ticksLeft: 3500,
    })), null);
    assert.equal(plan.planPowerAttackers(Object.assign({}, LIFE, {
        space: 1, hits: 2000000, linear: 3, ticksLeft: 4000,
    })), 1);
});

test('a seat with only one free neighbour cannot take two healers', () => {
    const isWalkable = grid(['25,24', '25,23']);
    assert.equal(plan.powerSeatCapacity(25, 25, isWalkable, 3, 2), 0);
});

test('two seats cap a bank at two attackers, so a 3-attacker calendar is refused', () => {
    const open = ['24,24', '26,24'];
    for (let x = 22; x <= 28; x++) open.push(`${x},23`);
    const isWalkable = grid(open);
    assert.equal(plan.powerSeatCapacity(25, 25, isWalkable, 3, 2), 2);
    // linear 12: n=2 needs 2681 > 2500 and a third seat is not available.
    assert.equal(plan.planPowerAttackers(Object.assign({}, LIFE, {
        space: 2, hits: 2000000, linear: 12, ticksLeft: 2500,
    })), null);
});

test('an open bank seats three attackers, and eight with the full ring', () => {
    assert.equal(plan.powerSeatCapacity(25, 25, allOpen(), 3, 2), 3);
    // Eight seats, each with two healers on the outer ring (perfect matching).
    assert.equal(plan.powerSeatCapacity(25, 25, allOpen(), 8, 2), 8);
});
