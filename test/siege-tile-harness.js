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

function testInteriorAndRetreat() {
    const outer = [{x: 1, y: 20}, {x: 25, y: 25}];
    assert(tile.anchorsFromRamparts(outer).length === 1, 'an interior rampart is not an anchor by itself');
    const open = function () { return true; };
    const anchors = tile.anchorsFromRamparts([], {
        structures: [{x: 25, y: 25, kind: 'tower'}],
        walkable: open,
    });
    assert(anchors.length > 0, 'an interior tower gets a flush 2×2, got ' + anchors.length);
    for (let i = 0; i < anchors.length; i++) {
        const spot = anchors[i];
        const covers = spot.x <= 25 && 25 <= spot.x + 1 && spot.y <= 25 && 25 <= spot.y + 1;
        assert(!covers, 'the 2×2 does not stand on the tower');
        let touches = false;
        for (let t = 0; t < 4; t++) {
            const x = spot.x + (t & 1);
            const y = spot.y + (t >> 1);
            const dx = x > 25 ? x - 25 : 25 - x;
            const dy = y > 25 ? y - 25 : 25 - y;
            if ((dx > dy ? dx : dy) <= 1) touches = true;
        }
        assert(touches, 'the 2×2 is flush to the tower');
    }
    const blocked = tile.anchorsFromRamparts([], {
        structures: [{x: 30, y: 30, kind: 'spawn'}],
        walkable: function () { return false; },
    });
    assert(blocked.length === 0, 'a 2×2 that cannot walk is dropped');
    const exit = tile.retreatStep(1, 20, {dx: -1, dy: 0});
    assert(exit && exit.x === 0 && exit.y === 20, 'retreat steps onto the exit tile, got ' + JSON.stringify(exit));
    assert(tile.retreatStep(0, 20, {dx: -1, dy: 0}) === null, 'past the exit the caller heads for the setup pad');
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
    assert(role.indexOf('followWorkTile') !== -1 && role.indexOf('stepBackAlongRetreat') !== -1,
        'the packed quad paths to the work tile and retreats toward the setup pad');
    assert(role.indexOf('allocateGroupHeal') !== -1, 'destination heals use the group allocator');
    const squad = read('default/modules/pathFinder/pathSquad.js');
    assert(squad.indexOf('nextStepBlocked') !== -1, 'squadMove forecasts the next step');
    const boosts = read('default/modules/bodies/bodySiegeBoosts.js');
    assert(boosts.indexOf('stepExceedsHeal') !== -1, 'the step gate uses tough-adjusted damage');
    assert(boosts.indexOf('damageFor') !== -1, 'heal sizing reads the planned tile');
    const log = read('default/modules/siegeLog.js');
    assert(log.indexOf('noteTile') !== -1, 'segment 32 records the tile');
    const dead = read('default/modules/module.cleanup.js');
    assert(dead.indexOf('noteFizzle') !== -1, 'a death in the target drops that tile');
}

testDamageAndRetreat();
testPlan();
testInteriorAndRetreat();
testStep();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege tile ok');
