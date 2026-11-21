'use strict';
// Plain-node harness: no Screeps VM. Extracts haulerAwayFromColony from the
// role source and checks its truth table, plus the call-order guard in
// performRoleActions().

const fs = require('fs');
const path = require('path');

const ROLE_PATH = path.join(__dirname, '../default/roles/role.hauler.js');
const BEGIN = '// BEGIN haulerAwayFromColony';
const END = '// END haulerAwayFromColony';

let failed = 0;
function check(label, actual, expected) {
    if (actual !== expected) {
        failed++;
        console.error('FAIL ' + label + ' expected=' + expected + ' actual=' + actual);
    }
}

const src = fs.readFileSync(ROLE_PATH, 'utf8');
const begin = src.indexOf(BEGIN);
const end = src.indexOf(END);
if (begin < 0 || end < 0 || end <= begin) {
    console.error('FAIL markers missing in role.hauler.js');
    process.exit(1);
}
const helperSrc = src.slice(begin + BEGIN.length, end);
const haulerAwayFromColony = new Function(helperSrc + '; return haulerAwayFromColony;')();

check("('E41S28', {colony: 'E41S29'})", haulerAwayFromColony('E41S28', {colony: 'E41S29'}), true);
check("('E41S29', {colony: 'E41S29'})", haulerAwayFromColony('E41S29', {colony: 'E41S29'}), false);
check("('E41S28', safeModeJob)", haulerAwayFromColony('E41S28', {colony: 'E41S29', safeModeJob: 1}), false);
check("('E41S28', breachLoad)", haulerAwayFromColony('E41S28', {colony: 'E41S29', breachLoad: 1}), false);
check("('E41S28', destination)", haulerAwayFromColony('E41S28', {colony: 'E41S29', destination: 'E41S28'}), false);
check("('E41S28', {})", haulerAwayFromColony('E41S28', {}), false);
check("('E41S28', undefined)", haulerAwayFromColony('E41S28', undefined), false);

const guard = 'haulerAwayFromColony(this.creep.room.name, this.creep.memory)';
const guardAt = src.indexOf(guard);
const retireAt = src.indexOf('this.retireBurstTender()');
if (guardAt < 0) {
    failed++;
    console.error('FAIL guard call missing from performRoleActions');
} else if (retireAt < 0 || guardAt > retireAt) {
    failed++;
    console.error('FAIL guard call must appear before this.retireBurstTender()');
}

if (failed) {
    process.exit(1);
}
console.log('hauler-away-harness: PASS');
process.exit(0);
