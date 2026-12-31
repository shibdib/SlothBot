// Slice 6: catchUpRoute is deleted. Engine enter catch-up owns grouped
// stragglers, including a body two rooms behind. A solo shibMove here was
// a second writer (multi-move and the bounce back over the arrival exit).
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const roleSrc = fs.readFileSync(path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js'), 'utf8');
const engineSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'squadEngine.js'), 'utf8');

assert.ok(roleSrc.indexOf('catchUpRoute') < 0, 'catchUpRoute is deleted');
assert.ok(roleSrc.indexOf('routeExitTile') < 0, 'routeExitTile is deleted');
assert.ok(roleSrc.indexOf('.shibMove') < 0 || roleSrc.indexOf('catchUpRoute') < 0,
    'no catchUpRoute shibMove');
assert.ok(engineSrc.indexOf('stragglerCatchupIntent') >= 0,
    'engine catch-up paths a straggler through its own room');
assert.ok(engineSrc.indexOf('inRoomCost(costAt, true, slot), FILE_MASK') >= 0
    || /searchPath\([\s\S]*FILE_MASK/.test(engineSrc),
    'straggler catch-up uses a one-body FILE_MASK search');
assert.ok(/bringIn[\s\S]{0,1200}stragglerCatchupIntent/.test(engineSrc),
    'split-squad bringIn uses the same catch-up pathing as deriveCatchup');
assert.ok(engineSrc.indexOf('Game.map.findRoute') >= 0,
    'catch-up next room uses findRoute, not only compass');

console.log('catchup-route-harness: PASS');
