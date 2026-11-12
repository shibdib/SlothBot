/*
 * Tower-dump vs heal for a squad. Does not need the Screeps VM.
 * Run: node test/squad-tank.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.TOUGH = 'tough';
global.HEAL = 'heal';
global.RANGED_ATTACK = 'ranged_attack';
global.MOVE = 'move';
global.ATTACK = 'attack';

const file = path.join(__dirname, '../default/modules/bodies/bodySiegeBoosts.js');
let src = fs.readFileSync(file, 'utf8');
src = src.replace("require('termKeep')", '({warehouseAmount() { return 0; }})');

const mod = {exports: {}};
vm.runInThisContext(
    '(function (exports, require, module) {\n' + src + '\n})',
    {filename: file}
)(mod.exports, function () {
    throw new Error('unexpected require');
}, mod);

const api = mod.exports;
const hitsFromDump = api.hitsFromDump;
const squadCanTankTowerDumps = api.squadCanTankTowerDumps;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// 6-tower close dump, T3 tough. Overflow past the armor is full damage.
assert(hitsFromDump(3600, 600, 0.3) === 2200, '600 T3 tough vs 3600 leaves 2200');
assert(hitsFromDump(3600, 200, 0.3) === 3134, '200 T3 tough vs 3600 leaves 3134');
assert(hitsFromDump(150, 200, 0.3) === 45, 'a cold tile stays inside the armor');
assert(hitsFromDump(3600, 0, 0.3) === 3600, 'no tough left is full damage');

const hot = {dump: 3600, toughHits: 600, toughMod: 0.3, heal: 1200, rangedHeal: 400};
const cold = {dump: 150, toughHits: 200, toughMod: 0.3, heal: 1200, rangedHeal: 400};
// Old check paired 3600 with the 200-tough body (3134 > 2400) and refused to close.
assert(hitsFromDump(3600, 200, 0.3) > 2400, 'the old pairing is not covered');
assert(squadCanTankTowerDumps([hot, cold], function () { return 1; }) === true,
    'each body uses its own tile when the partner is in close-heal range');
assert(squadCanTankTowerDumps([hot, cold], function () { return 2; }) === false,
    'range 2 only adds ranged heal, which does not cover the hot body');
assert(squadCanTankTowerDumps([hot], function () { return 1; }) === false, 'one healer cannot cover 2200');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('squad tank ok');
