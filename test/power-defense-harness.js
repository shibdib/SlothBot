/*
 * Operator defense ranks: upgrade order, the spawn-3 freeze, and which
 * barrier fortify picks. No Screeps VM.
 * Run: node test/power-defense-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

const PWR_GENERATE_OPS = 1;
const PWR_OPERATE_SPAWN = 2;
const PWR_OPERATE_TOWER = 3;
const PWR_OPERATE_EXTENSION = 4;
const PWR_OPERATE_LAB = 5;
const PWR_OPERATE_TERMINAL = 6;
const PWR_OPERATE_STORAGE = 7;
const PWR_SHIELD = 8;
const PWR_REGEN_SOURCE = 9;
const PWR_REGEN_MINERAL = 10;
const PWR_OPERATE_POWER = 11;
const PWR_FORTIFY = 12;
const PWR_OPERATE_FACTORY = 13;

const EARLY = [0, 2, 7, 14, 22];
const LATE = [10, 11, 12, 14, 22];

global.PWR_GENERATE_OPS = PWR_GENERATE_OPS;
global.PWR_OPERATE_SPAWN = PWR_OPERATE_SPAWN;
global.PWR_OPERATE_TOWER = PWR_OPERATE_TOWER;
global.PWR_OPERATE_EXTENSION = PWR_OPERATE_EXTENSION;
global.PWR_OPERATE_LAB = PWR_OPERATE_LAB;
global.PWR_OPERATE_TERMINAL = PWR_OPERATE_TERMINAL;
global.PWR_OPERATE_STORAGE = PWR_OPERATE_STORAGE;
global.PWR_SHIELD = PWR_SHIELD;
global.PWR_REGEN_SOURCE = PWR_REGEN_SOURCE;
global.PWR_REGEN_MINERAL = PWR_REGEN_MINERAL;
global.PWR_OPERATE_POWER = PWR_OPERATE_POWER;
global.PWR_FORTIFY = PWR_FORTIFY;
global.PWR_OPERATE_FACTORY = PWR_OPERATE_FACTORY;
global.POWER_INFO = {};
[PWR_GENERATE_OPS, PWR_OPERATE_SPAWN, PWR_OPERATE_TOWER, PWR_OPERATE_EXTENSION,
    PWR_OPERATE_LAB, PWR_OPERATE_TERMINAL, PWR_OPERATE_STORAGE, PWR_SHIELD,
    PWR_FORTIFY, PWR_OPERATE_FACTORY].forEach((id) => {
    global.POWER_INFO[id] = {level: EARLY};
});
[PWR_REGEN_SOURCE, PWR_REGEN_MINERAL, PWR_OPERATE_POWER].forEach((id) => {
    global.POWER_INFO[id] = {level: LATE};
});

const spec = require(path.join(__dirname, '../default/modules/powerSpec.js'));
const hd = require(path.join(__dirname, '../default/modules/module.homeDefense.js'));

function indexOf(plan, power, max) {
    for (let i = 0; i < plan.length; i++) {
        if (plan[i].power === power && (max == null || plan[i].max === max)) return i;
    }
    return -1;
}

function learned(ops, spawn, extension, extra) {
    const powers = {};
    if (ops) powers[PWR_GENERATE_OPS] = {level: ops};
    if (spawn) powers[PWR_OPERATE_SPAWN] = {level: spawn};
    if (extension) powers[PWR_OPERATE_EXTENSION] = {level: extension};
    if (extra) {
        for (const id in extra) powers[id] = {level: extra[id]};
    }
    return powers;
}

function testPlanOrder() {
    const eco = spec.ecoPlan();
    const tower = indexOf(eco, PWR_OPERATE_TOWER, 1);
    const shield = indexOf(eco, PWR_SHIELD, 1);
    const fort = indexOf(eco, PWR_FORTIFY, 1);
    assert.ok(tower >= 0 && shield > tower && fort > shield, 'eco defense ranks are tower, shield, fortify');
    assert.ok(indexOf(eco, PWR_OPERATE_SPAWN, 3) < tower, 'spawn 3 still comes before defense');
    assert.ok(fort < indexOf(eco, PWR_OPERATE_POWER), 'defense is ahead of operate-power');
    assert.ok(fort < indexOf(eco, PWR_REGEN_SOURCE), 'defense is ahead of regen source');
    assert.ok(fort < indexOf(eco, PWR_OPERATE_SPAWN, 5), 'defense is ahead of spawn 4+');
    assert.ok(fort < indexOf(eco, PWR_GENERATE_OPS, 5), 'defense is ahead of ops 4+');
    eco.forEach((step) => {
        if (step.power === PWR_OPERATE_TOWER || step.power === PWR_SHIELD || step.power === PWR_FORTIFY) {
            assert.strictEqual(step.max, 1);
        }
    });

    const lab = spec.labPlan();
    assert.ok(indexOf(lab, PWR_FORTIFY, 1) < indexOf(lab, PWR_OPERATE_TERMINAL));
    assert.ok(indexOf(lab, PWR_OPERATE_LAB, 2) < indexOf(lab, PWR_OPERATE_TOWER, 1));

    const factory = spec.factoryPlan(5);
    assert.ok(indexOf(factory, PWR_OPERATE_FACTORY, 1) < indexOf(factory, PWR_SHIELD, 1));
    assert.ok(indexOf(factory, PWR_FORTIFY, 1) < indexOf(factory, PWR_OPERATE_FACTORY, 5));
    assert.ok(indexOf(factory, PWR_FORTIFY, 1) < indexOf(factory, PWR_OPERATE_TERMINAL));

    const generalist = spec.generalistPlan();
    assert.ok(indexOf(generalist, PWR_FORTIFY, 1) < indexOf(generalist, PWR_REGEN_SOURCE));
}

function testUpgradeChoice() {
    const eco = spec.ecoPlan();
    assert.strictEqual(spec.selectUpgradeStep(eco, {}, 0, false).power, PWR_GENERATE_OPS,
        'a new operator still learns generate-ops first');

    const early = learned(2, 2, 0);
    assert.strictEqual(spec.selectUpgradeStep(eco, early, 4, false).power, PWR_OPERATE_EXTENSION,
        'the first extension rank is still ahead of defense');

    const ready = learned(3, 3, 1);
    assert.strictEqual(spec.selectUpgradeStep(eco, ready, 10, false).power, PWR_OPERATE_TOWER,
        'tower is next once spawn 3 and ops 3 are in, before operate-power');
    assert.strictEqual(spec.selectUpgradeStep(eco, ready, 14, true).power, PWR_OPERATE_TOWER,
        'the spawn-3 freeze still awards tower');

    const shielded = learned(3, 3, 1, {
        [PWR_OPERATE_TOWER]: 1,
        [PWR_SHIELD]: 1,
        [PWR_FORTIFY]: 1,
    });
    assert.strictEqual(spec.selectUpgradeStep(eco, shielded, 14, true), null,
        'a frozen operator with the three ranks does not buy ops 4');
    assert.strictEqual(spec.selectUpgradeStep(eco, shielded, 14, false).power, PWR_GENERATE_OPS);
    assert.strictEqual(spec.selectUpgradeStep(eco, shielded, 14, false).max, 5);

    assert.strictEqual(spec.ecoUpgradeFrozen('eco', 3, true, true), true);
    assert.strictEqual(spec.ecoUpgradeFrozen('eco', 2, true, true), false);
    assert.strictEqual(spec.ecoUpgradeFrozen('eco', 3, false, true), false);
    assert.strictEqual(spec.ecoUpgradeFrozen('generalist', 3, true, true), true);
    assert.strictEqual(spec.ecoUpgradeFrozen('lab', 5, true, true), false);
    assert.strictEqual(spec.labUpgradeFrozen('lab', 11, true), true);
    assert.strictEqual(spec.labUpgradeFrozen('lab', 11, false), false);

    const focus = spec.pickUpgradeFocus([
        {name: 'operator_2', level: 9, frozen: true, defense: false},
        {name: 'operator_4', level: 8, frozen: true, defense: true},
        {name: 'operator_10', level: 12, frozen: false, defense: false},
    ]);
    assert.strictEqual(focus.name, 'operator_4',
        'a frozen operator who still needs defense spends the level');
    assert.strictEqual(spec.pickUpgradeFocus([
        {name: 'a', level: 9, frozen: true, defense: false},
        {name: 'b', level: 11, frozen: true, defense: false},
    ]), null, 'when every frozen operator has the ranks, GPL banks');
}

function testThreatAndReport() {
    assert.strictEqual(spec.liveThreatLevel({threatLevel: 3, _tp: 3, _tt: 1}), 3);
    assert.strictEqual(spec.liveThreatLevel({threatLevel: 0, _tp: 4, _tt: 1}), 0,
        'eco uses the live field, so it resumes the tick hostiles leave');
    assert.strictEqual(spec.liveThreatLevel(null), 0);

    const summary = spec.defenseRankSummary([
        {name: 'operator_10', spec: 'eco', level: 12, tower: 1, shield: 0, fortify: 0},
        {name: 'operator_4', spec: 'eco', level: 8, tower: 0, shield: 0, fortify: 0},
    ]);
    assert.strictEqual(summary.n, 2);
    assert.strictEqual(summary.tower, 1);
    assert.strictEqual(summary.shield, 0);
    assert.strictEqual(summary.fortify, 0);
    assert.ok(summary.line.indexOf('operator_10 eco L12 def=tower1') >= 0);
    assert.ok(summary.line.indexOf('operator_4 eco L8 def=none') >= 0);
    assert.ok(summary.line.indexOf('1/2 tower, 0/2 shield, 0/2 fort') >= 0);
}

function testFortifyTarget() {
    const strong = {id: 'strong', x: 40, y: 10, attack: 20, attackBoost: 4, boosted: true};
    const weak = {id: 'weak', x: 10, y: 10, attack: 1};
    const face = hd.pickFortifyBarrier([weak, strong], [
        {id: 'fat-near-weak', x: 10, y: 10, hits: 3000000},
        {id: 'chewed', x: 41, y: 10, hits: 4000},
        {id: 'far', x: 2, y: 2, hits: 1000},
    ], 10000);
    assert.strictEqual(face.id, 'chewed');
    assert.strictEqual(face.reason, 'face');

    const stood = hd.pickFortifyBarrier([strong], [
        {id: 'stood', x: 40, y: 10, hits: 5000000},
    ], 10000);
    assert.strictEqual(stood.id, 'stood');
    assert.strictEqual(stood.reason, 'under');

    const remote = hd.pickFortifyBarrier([strong], [
        {id: 'quiet', x: 8, y: 8, hits: 2000},
    ], 10000);
    assert.strictEqual(remote.id, 'quiet');
    assert.strictEqual(remote.reason, 'breach');

    const skipped = hd.pickFortifyBarrier([strong], [
        {id: 'held', x: 40, y: 10, hits: 3000, fortified: true},
        {id: 'next', x: 41, y: 10, hits: 8000},
    ], 10000);
    assert.strictEqual(skipped.id, 'next');

    assert.strictEqual(hd.pickFortifyBarrier([], [{id: 'wall', x: 1, y: 1, hits: 100}], 10000), null);
    assert.strictEqual(hd.RAMPART_BREACH_HITS, 10000);
}

function testCanUpgradePicksLowest() {
    global._ = {
        size: (obj) => (obj ? Object.keys(obj).length : 0),
        sum: (obj, prop) => Object.keys(obj || {}).reduce((n, key) => n + ((obj[key] && obj[key][prop]) || 0), 0),
    };
    const younger = {
        name: 'operator_b', my: true, id: 'b', level: 6,
        memory: {specialty: 'eco'},
        powers: {[PWR_OPERATE_SPAWN]: {level: 2}},
    };
    const older = {
        name: 'operator_a', my: true, id: 'a', level: 9,
        memory: {specialty: 'eco'},
        powers: {[PWR_OPERATE_SPAWN]: {level: 3}},
    };
    global.MY_ROOMS = [];
    global.Game = {
        time: 50,
        gpl: {level: 20},
        powerCreeps: {operator_a: older, operator_b: younger},
        rooms: {},
    };
    assert.strictEqual(spec.canUpgrade(younger), true, 'the lowest operator spends the spare level');
    assert.strictEqual(spec.canUpgrade(older), false);
    global.Game.gpl.level = 17;
    global.Game.time = 51;
    assert.strictEqual(spec.canUpgrade(younger), false, 'zero spare still blocks every upgrade');
}

function main() {
    testPlanOrder();
    testUpgradeChoice();
    testThreatAndReport();
    testFortifyTarget();
    testCanUpgradePicksLowest();
    console.log('power-defense-harness: ok');
}

main();
