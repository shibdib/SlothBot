/*
 * Attack-tile planner, heal cap, and the step-back order.
 * Run: node test/siege-tile-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const tile = require(path.join(__dirname, '../default/modules/siegeTile.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testDamageAndRetreat() {
    assert(tile.towerHit(5, 600) === 600, 'a tower is full power at range 5');
    assert(tile.towerHit(20, 600) === 150, 'a tower falls to 150 at range 20');
    assert(tile.footprintDamage(2, 20, [{x: 40, y: 10, mult: 1}]) < 300, 'a far 2×2 is a cold tile');
    const west = tile.retreatOf(2, 20);
    assert(west.ret === 'w' && west.dx === -1, 'the west edge retreats west, got ' + west.ret);
    const south = tile.retreatOf(25, 46);
    assert(south.ret === 's' && south.dy === 1, 'the south edge retreats south, got ' + south.ret);
}

function testPlan() {
    const ramparts = [{x: 1, y: 20}, {x: 47, y: 10}];
    const anchors = tile.anchorsFromRamparts(ramparts);
    assert(anchors.length === 2, 'only the outer ramparts become anchors, got ' + anchors.length);
    const towers = [{x: 46, y: 10, mult: 1}, {x: 46, y: 12, mult: 1}];
    const plan = tile.planWorkTile({towers: towers, anchors: anchors, hps: 1000, margin: 0.8});
    assert(plan && plan.x < 10, 'the quad picks the cold outer tile, got ' + JSON.stringify(plan));
    assert(plan.dmg <= 800, 'the tile stays under heal × 0.8, got ' + plan.dmg);
    assert(plan.ret === 'w', 'the cold tile retreats west');

    const again = tile.planWorkTile({
        towers: towers, anchors: anchors, hps: 1000, margin: tile.marginFor(1), avoid: {'2,20': 1},
    });
    assert(again && (again.x !== 2 || again.y !== 20), 'a wiped tile is not reused, got ' + JSON.stringify(again));
    assert(tile.marginFor(0) === 0.8 && tile.marginFor(1) === 0.7 && tile.marginFor(9) === 0.5, 'the cap tightens after losses and floors at 0.5');
}

function testStep() {
    assert(tile.stepOrder(true, 0) === 'back', 'too much incoming steps back');
    assert(tile.stepOrder(false, 4) === 'in', 'a cool squad walks to the tile');
    assert(tile.stepOrder(false, 0) === 'work', 'on the tile it dismantles');
}

function testWiring() {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const role = read('default/roles/role.longbowSquad.js');
    assert(role.indexOf('stepSiegePlan') !== -1 && role.indexOf('_siegeOldTank') !== -1, 'the freeze returns call the step-back loop');
    const boosts = read('default/modules/bodies/bodySiegeBoosts.js');
    assert(boosts.indexOf('damageFor') !== -1, 'heal sizing reads the planned tile');
    const log = read('default/modules/siegeLog.js');
    assert(log.indexOf('noteTile') !== -1, 'segment 32 records the tile');
    const dead = read('default/modules/module.cleanup.js');
    assert(dead.indexOf('noteFizzle') !== -1, 'a death in the target drops that tile');
}

testDamageAndRetreat();
testPlan();
testStep();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege tile ok');
