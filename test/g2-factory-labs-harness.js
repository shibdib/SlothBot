/*
 * G2 factory/labs/evac/cleaner harness. No Screeps VM.
 * Run: node test/g2-factory-labs-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BE = require(path.join(ROOT, 'default/modules/module.breachEvac.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function readSrc(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// Text from `header` up to (not including) `stop`.
function sliceBetween(src, header, stop) {
    const start = src.indexOf(header);
    if (start < 0) return '';
    const end = src.indexOf(stop, start + header.length);
    return end < 0 ? src.slice(start) : src.slice(start, end);
}

// 1) factoryController: batchMargin is imported from module.reactionPlan and stepMargin uses it.
const fc = readSrc('default/modules/module.factoryController.js');
const fcImport = fc.match(/const \{[^}]*\} = require\('module\.reactionPlan'\);/);
assert(fcImport && /\bbatchMargin\b/.test(fcImport[0]),
    'factoryController imports batchMargin from module.reactionPlan');
const stepBody = sliceBetween(fc, 'static stepMargin(resource) {', 'static energyTarget(room) {');
assert(/batchMargin\(/.test(stepBody), 'stepMargin calls batchMargin');
assert(!fcImport || /\bbatchMargin\b/.test(fcImport[0]) || !/batchMargin\(/.test(stepBody),
    'stepMargin does not call an unbound batchMargin');

// 2) pickStorageCargo: fee energy first while terminal is below reserve.
const FEE = BE.FEE_RESERVE;
const storageStore = {energy: 50000, XGHO2: 3000};
const short = BE.pickStorageCargo(storageStore, {energy: 500}, 100000, null, FEE);
assert(short && short.resource === 'energy',
    'terminal below fee reserve loads energy before minerals');
assert(short && short.amount > 0 && short.amount <= FEE - 500,
    'fee energy amount moves terminal toward the reserve');

const funded = BE.pickStorageCargo(storageStore, {energy: FEE + 500}, 100000, null, FEE);
assert(funded && funded.resource === 'XGHO2',
    'terminal holding the reserve still prefers the mineral pile');

// 3) role.cleaner: a no-WORK creep recycles (or suicides), not only skips dismantle.
const cleaner = readSrc('default/roles/role.cleaner.js');
const housekeeping = sliceBetween(cleaner, 'housekeeping() {', 'barrierCleaning() {');
assert(/!this\.creep\.hasActiveBodyparts\(WORK\)/.test(housekeeping),
    'cleaner checks for active WORK in housekeeping');
assert(/recycleCreep\(\)|suicide\(\)/.test(housekeeping),
    'cleaner recycles or suicides when it has no WORK');

// 4) labController dryHold: recheck path consults empireStockWouldSkip and can fall through.
const lab = readSrc('default/modules/module.labController.js');
const dryBody = sliceBetween(lab, 'dryHold(room, labs) {', 'dropDeadCook(room, boost, age) {');
assert(/empireStockWouldSkip\(room, boost\)/.test(dryBody),
    'dryHold recheck consults empireStockWouldSkip');
assert(/return false;/.test(dryBody),
    'dryHold can return false so the caller retargets');

if (failed) {
    console.error(failed + ' failed');
    console.error('g2-factory-labs-harness: FAIL');
    process.exit(1);
}
console.log('g2-factory-labs-harness: PASS');
process.exit(0);
