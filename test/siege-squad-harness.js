/*
 * Dismantle vs attack, T3 move sizing, healer-first spawn, adjacent launch.
 * Run: node test/siege-squad-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testLoadout() {
    const stocks = {XZH2O: 67532, XUH2O: 788, ZH2O: 0, UH2O: 0, ZH: 0, UH: 0};
    const attack = shape.stockedTier(stocks, shape.ATTACK_CHAIN);
    const dismantle = shape.stockedTier(stocks, shape.DISMANTLE_CHAIN);
    assert(attack === 3 && dismantle === 3, 'both T3 minerals count as tier 3, got ' + attack + '/' + dismantle);
    assert(shape.weaponLoadout(attack, dismantle, false) === 'dismantle', 'equal tiers stay on dismantle');
    assert(shape.weaponLoadout(3, 1, false) === 'melee', 'attack two tiers ahead uses melee');
    assert(shape.weaponLoadout(2, 1, false) === 'dismantle', 'one tier ahead is not enough');
    assert(shape.weaponLoadout(3, 0, true) === 'ranged', 'creep-heavy rooms stay ranged');
    assert(shape.stockedTier({UH: 100}, shape.ATTACK_CHAIN) === 1, 'T1 is the bottom of a three-long chain');
}

function testMoveSizing() {
    assert(shape.movePartsFor(4) === 10, 'T3 move is 10 parts on a 50-part body, got ' + shape.movePartsFor(4));
    assert(shape.movePartsFor(1) === 25, 'unboosted move stays 25, got ' + shape.movePartsFor(1));
    const heal = shape.combatFill(40, 8, 10);
    assert(heal >= 20 && heal === 32, 'freed parts become heal, got ' + heal);
    const work = shape.combatFill(40, 8, 30);
    assert(work === 32, 'work fills the same budget, got ' + work);
}

function testPairing() {
    assert(shape.wantHealerBody(0, 0, 4) === true, 'the first body of an empty wave is a healer');
    assert(shape.wantHealerBody(0, 1, 2) === false, 'the second body of a duo is the weapon');
    assert(shape.wantHealerBody(1, 1, 4) === true, 'the second pair also starts with a healer');
    assert(shape.wantHealerBody(1, 2, 4) === false, 'the last slot is the second weapon');

    const apart = [
        {weapon: true, x: 10, y: 10},
        {healer: true, x: 12, y: 10},
    ];
    assert(shape.weaponsBesideHealer(apart) === false, 'a healer two tiles away does not release the weapon');
    apart[1].x = 11;
    assert(shape.weaponsBesideHealer(apart) === true, 'an adjacent healer releases the weapon');
    assert(shape.weaponsBesideHealer([{weapon: true, x: 10, y: 10}]) === false, 'a weapon alone does not release');
    assert(shape.weaponsBesideHealer([{weapon: true, x: 10, y: 10, spawning: true}, {healer: true, x: 10, y: 11}]) === false, 'a spawning body holds the wave');
}

function testWiring() {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const spawn = read('default/modules/spawning/spawnGlobal.js');
    assert(spawn.indexOf('closeLoadout') !== -1 && spawn.indexOf("loadout === 'dismantle'") !== -1, 'rampart waves queue dismantle');
    const body = read('default/modules/bodies/bodyMilitary.js');
    assert(body.indexOf('wantHealerBody') !== -1 && body.indexOf('work = weapon') !== -1, 'the duo builder spawns a healer first and can build work');
    const move = read('default/modules/bodies/bodySiegeBoosts.js');
    assert(move.indexOf('t3Factor >= 4') !== -1, 'stocked T3 move is required');
    const role = read('default/roles/role.longbowSquad.js');
    assert(role.indexOf('weaponsBesideHealer') !== -1, 'launch waits for an adjacent healer');
    const reserve = read('default/modules/siegeReserve.js');
    assert(reserve.indexOf('dismantle') !== -1 && reserve.indexOf('XZH2O') !== -1, 'the reservation includes dismantle and move');
}

testLoadout();
testMoveSizing();
testPairing();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege squad ok');
