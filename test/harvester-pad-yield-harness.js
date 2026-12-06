'use strict';
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../default/roles/role.stationaryHarvester.js'), 'utf8');

const start = src.indexOf('function replacementInPosition');
if (start < 0) {
    console.error('FAIL replacementInPosition not found');
    process.exit(1);
}
const endMarker = src.indexOf('\n}\n', start);
const body = src.slice(start, endMarker + 3);
const replacementInPosition = new Function(body + '; return replacementInPosition;')();

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function pos(x, y) {
    return {
        x: x,
        y: y,
        getRangeTo(p) { return Math.max(Math.abs(x - p.x), Math.abs(y - p.y)); },
        isNearTo(p) { return this.getRangeTo(p) <= 1; },
        isEqualTo(p) { return x === p.x && y === p.y; },
    };
}

const source = pos(10, 10);
const pad = pos(11, 10);

// Live E31S16 case: replacement range 2 from source, next to pad.
assert(replacementInPosition(pos(12, 11), source, pad) === true, 'next to pad at range 2 from source should yield');
// Two tiles from pad.
assert(replacementInPosition(pos(13, 10), source, pad) === false, 'two tiles from pad should not yield');
// Standing on the pad.
assert(replacementInPosition(pos(11, 10), source, pad) === true, 'on pad should yield');
// No pad: falls back to source range.
assert(replacementInPosition(pos(11, 11), source, null) === true, 'no pad, adjacent to source should yield');
assert(replacementInPosition(pos(12, 12), source, null) === false, 'no pad, range 2 from source should not yield');

// Wiring checks on the role source.
assert(src.includes('replacementInPosition(other.pos, source.pos'), 'yieldPadToReplacement should call replacementInPosition');
assert(!src.includes('other.pos.getRangeTo(source) > 1'), 'old range-1 source check should be gone');
assert(src.includes('RoleStationaryHarvester.padYields'), 'padYields export should exist');

// Unassigned harvesters claim before yield/retarget/pad and are visible to peers.
assert(src.includes('const UNCLAIMED_KEY'), 'unassigned harvesters get their own claim bucket');
assert(src.includes('const key = sid || UNCLAIMED_KEY;'), 'homeHarvestersBySource indexes unassigned harvesters');
assert(src.includes('function noteHomeClaim('), 'a claim is recorded in the same-tick claim map');
assert(src.includes('claimUncoveredSource() {'), 'claimUncoveredSource is defined');
assert(src.includes('this.claimUncoveredSource();'), 'performRoleActions calls claimUncoveredSource');
assert(src.indexOf('this.claimUncoveredSource();') < src.indexOf('this.retargetEmptyHomeSource();'),
    'claim runs before retarget');
assert(src.indexOf('this.claimUncoveredSource();') < src.indexOf('if (this.yieldPadToReplacement()) return;'),
    'claim runs before yield');
assert(!src.includes('return this.creep.suicide();'), 'findSource does not suicide an unassigned harvester');

if (failed) {
    process.exit(1);
}
console.log('harvester-pad-yield-harness ok');
