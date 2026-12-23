'use strict';
const path = require('path');
let failed = 0;
let passed = 0;
function assert(cond, msg) {
    if (cond) { passed++; console.log('PASS ' + msg); }
    else { failed++; console.error('FAIL ' + msg); }
}
const shape = require(path.join(__dirname, '../default/modules/siegeSquad'));

// Late spawn: no release, no departure before the whole wave is ready.
assert(shape.musterReleaseReady(4, [0, 1, 2], 2) === false, 'three bodies do not release a four-body wave');
assert(shape.musterReleaseReady(4, [0, 1, 2, null], 2) === false, 'spawning fourth body does not release');
assert(shape.musterReleaseReady(4, [0, 1, 2, 3], 2) === false, 'fourth body outside muster range does not release');
assert(shape.musterReleaseReady(4, [0, 1, 2, 2], 2) === true, 'all four alive within range releases');
assert(shape.musterHoldRange() === 2, 'muster hold range holds four bodies');

function fake(name) { return {name: name, memory: {misc: {waitFor: 4}}}; }
const mates = [fake('a'), fake('b'), fake('c'), fake('d')];
assert(shape.markWaveReleased(mates) === 4, 'markWaveReleased marks all four mates');
for (let i = 0; i < mates.length; i++) {
    assert(shape.squadCommitted(mates[i].memory), 'mate ' + mates[i].name + ' committed after release');
}
mates[0].memory.misc.sealed = undefined;
mates[0].memory.initialFormUp = undefined;
assert(shape.squadCommitted(mates[0].memory) === false, 'squadCommitted is sealed/form-up, not the released latch');
assert(!!mates[0].memory.lowTowerReleased, 'released latch survives sealed clearing - no return to muster');

// Four-body wave, one late spawn: muster holds, then one release tick,
// then engine departure; a dead mate after release does not reopen muster.
const wave = [fake('w1'), fake('w2'), fake('w3'), fake('w4')];
let released = false;
let departures = 0;
function tick(ranges) {
    if (released) { departures++; return 'engine'; }
    if (shape.musterReleaseReady(4, ranges, shape.musterHoldRange())) {
        shape.markWaveReleased(wave);
        released = true;
        return 'hold-release';
    }
    return 'muster-hold';
}
assert(tick([0, 1, 2]) === 'muster-hold' && departures === 0, 'no departure before release with late spawn missing');
assert(tick([0, 1, 2, null]) === 'muster-hold' && departures === 0, 'no departure while fourth is spawning');
assert(tick([0, 1, 2, 2]) === 'hold-release' && departures === 0, 'release tick marks whole wave and does not depart yet');
assert(tick([0, 1, 2, 2]) === 'engine' && departures === 1, 'tick after release departs via engine, not muster');
assert(tick([0, 1]) === 'engine', 'dead mate after release does not reopen muster');

// Reachable muster pad: walkable 3x3, away from spawns and labs.
const blocked = function (x, y) {
    return x < 1 || y < 1 || x > 48 || y > 48 || (x === 25 && y === 25);
};
const spawnDist = function (x, y) { return Math.max(Math.abs(x - 25), Math.abs(y - 25)); };
const labDist = function (x, y) { return Math.max(Math.abs(x - 30), Math.abs(y - 25)); };
const pad = shape.pickLowTowerPad({x: 25, y: 25}, blocked, spawnDist, labDist);
assert(!!pad, 'pickLowTowerPad finds a pad');
if (pad) {
    assert(spawnDist(pad.x, pad.y) >= 5, 'pad is away from spawns');
    assert(labDist(pad.x, pad.y) >= 4, 'pad is away from labs');
    let open = true;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (blocked(pad.x + dx, pad.y + dy)) open = false;
        }
    }
    assert(open, 'pad 3x3 is walkable so range holds four');
}
console.log(passed + ' passed, ' + failed + ' failed');
if (typeof process !== 'undefined') process.exit(failed ? 1 : 0);
