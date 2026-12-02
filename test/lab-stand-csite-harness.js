/*
 * SB-24 dojo regression: an own obstacle construction site on the nearest
 * lab stand must not be picked (the engine refuses the step; the boosting
 * body stalled 1300 ticks at the labs).
 * Run: node test/lab-stand-csite-harness.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
function assert(cond, msg) { if (!cond) { failed++; console.error('FAIL ' + msg); } }

// Pure rule.
assert(shape.siteBlocksStand({my: true, structureType: 'extension'}) === true, 'own extension site blocks');
assert(shape.siteBlocksStand({my: true, structureType: 'lab'}) === true, 'own lab site blocks');
assert(shape.siteBlocksStand({my: true, structureType: 'road'}) === false, 'own road site is walkable');
assert(shape.siteBlocksStand({my: true, structureType: 'container'}) === false, 'own container site is walkable');
assert(shape.siteBlocksStand({my: true, structureType: 'rampart'}) === false, 'own rampart site is walkable');
assert(shape.siteBlocksStand({my: false, structureType: 'extension'}) === false, 'foreign site does not block');
assert(shape.siteBlocksStand(null) === false, 'no site');

// Dojo layout: lab (17,32), creep at (16,30), extension site on (17,31).
const sites = {'17,31': {my: true, structureType: 'extension'}};
const walls = new Set(['16,31', '18,31']);
const blocked = (x, y) => walls.has(x + ',' + y) || shape.siteBlocksStand(sites[x + ',' + y]);
const stand = shape.labStand({x: 17, y: 32}, {x: 16, y: 30}, blocked, 1);
assert(stand && !(stand.x === 17 && stand.y === 31), 'stand skips the site tile, got ' + JSON.stringify(stand));
assert(stand && Math.max(Math.abs(stand.x - 17), Math.abs(stand.y - 32)) === 1, 'stand is adjacent to the lab');

const pad = shape.labPad({x: 17, y: 32}, {x: 16, y: 30}, blocked);
assert(pad && Math.max(Math.abs(pad.x - 17), Math.abs(pad.y - 32)) === 2, 'the wait pad is off the stand');
assert(shape.boostParkRange(false) === 2 && shape.boostParkRange(true) === 1,
    'wait at range 2, step on at range 1');

// Wiring: labTileBlocked consults construction sites through siteBlocksStand.
const src = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creep.js'), 'utf8');
const fn = src.slice(src.indexOf('function labTileBlocked('), src.indexOf('function moveNearLab('));
assert(/LOOK_CONSTRUCTION_SITES/.test(fn), 'labTileBlocked looks up construction sites');
assert(/siteBlocksStand\(/.test(fn), 'labTileBlocked uses siteBlocksStand');

if (failed) { console.error(failed + ' failure(s)'); process.exit(1); }
console.log('lab-stand-csite-harness: OK');
