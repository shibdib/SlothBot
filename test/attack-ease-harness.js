/*
 * Attack-ease math and the intel fields it hangs on.
 * Run: node test/attack-ease-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function read(rel) {
    return fs.readFileSync(path.join(root, rel), 'utf8');
}

function loadAttackEase() {
    const src = read('default/prototypes/prototype.room.js');
    const start = src.indexOf('function attackEase');
    const end = src.indexOf('function writeAttackEase');
    assert(start > 0 && end > start, 'attackEase is in the room prototype');
    return new Function(src.slice(start, end) + '\nreturn attackEase;')();
}

const attackEase = loadAttackEase();
const now = 100000;

assert(attackEase(null, now) === null, 'missing intel has no ease');
assert(attackEase({towers: 6}, now) === null, 'an unowned room has no ease');

const easy = attackEase({
    owner: 'Rival',
    towers: 1,
    towerEnergy: 10,
    breach: 0,
    breachAt: now,
    level: 2,
    storageEnergy: 200000,
    terminalEnergy: 50000,
    spawns: 1,
}, now);
assert(easy && easy.c === 0, 'a dry RCL2 with an open edge costs nothing: ' + JSON.stringify(easy));
assert(easy.v === 13, 'stored energy and a spawn are the value: ' + easy.v);

const hard = attackEase({
    owner: 'Rival',
    towers: 6,
    towerEnergy: 6000,
    attackAt: now,
    attackTowerDmg: 3000,
    breach: 5000000,
    breachAt: now,
    level: 8,
    safemode: now + 1000,
    boostedDefense: 3,
    defSeen: 4,
    spawns: 3,
    storageEnergy: 10000,
}, now);
assert(hard.c === 80, 'full towers, a hot face, safe mode, and T3 defense cost 80: ' + hard.c);
assert(hard.v === 9, 'three spawns with a small store are value 9: ' + hard.v);

const staleFace = attackEase({
    owner: 'Rival',
    attackAt: now - 5000,
    attackTowerDmg: 3000,
}, now);
assert(staleFace.c === 0, 'face damage older than 2000 ticks is left out');

const cooled = attackEase({
    owner: 'Rival',
    safeModeAvailable: 1,
    safeModeCooldown: now + 5000,
}, now);
assert(cooled.c === 0, 'a safe-mode charge on cooldown is not a threat');

const ready = attackEase({
    owner: 'Rival',
    safeModeAvailable: 2,
    safeModeCooldown: now - 1,
}, now);
assert(ready.c === 8, 'a ready safe-mode charge adds cost');

const agedBreach = attackEase({
    owner: 'Rival',
    breach: 0,
    breachAt: now - 9000,
    cached: now - 1000,
    rampartMinHP: 2000000,
}, now);
assert(agedBreach.c === 2, 'a newer rampart minimum replaces an old open-edge sample: ' + agedBreach.c);

const freshBreach = attackEase({
    owner: 'Rival',
    breach: 0,
    breachAt: now,
    cached: now - 5000,
    rampartMinHP: 9000000,
}, now);
assert(freshBreach.c === 0, 'a fresh open edge beats a stale rampart minimum');

const room = read('default/prototypes/prototype.room.js');
const route = read('default/modules/pathFinder/pathRoute.js');
assert(room.indexOf('shardName') === -1, 'room intel no longer stores the shard name');
assert(room.indexOf('roomIntel.extensions =') === -1, 'extension counts are not stored');
assert(room.indexOf('towerEnergy') !== -1, 'tower energy is stored from the tower walk');
assert(room.indexOf('easeC') !== -1 && room.indexOf('easeV') !== -1, 'ease is two numbers');
assert(room.indexOf('breachAt') !== -1, 'the exit sample has a tick');
assert(room.indexOf("until: Game.time + portal.ticksToDecay") !== -1, 'portal decay is an absolute tick');
assert(route.indexOf('intel.microUpdate || intel.cached') !== -1, 'old portal rows age from the light scan');
assert(route.indexOf('data.until') !== -1, 'new portal rows use until');
assert(read('default/modules/module.diplomacy.js').indexOf('pathingPenalty') === -1, 'pathingPenalty is not written');
assert(read('default/modules/module.defense.js').indexOf('alertEmail') === -1, 'alertEmail is not written');
assert(read('default/roles/role.cleaner.js').indexOf('claimClear') === -1, 'claimClear is not stored on intel');
assert(read('default/modules/roomPlanner/planRoads.js').indexOf('roadCount') === -1, 'road plans do not store a road count');
assert(read('default/modules/highCommand/hcUtils.js').indexOf('function scoreTarget') !== -1, 'target selection is still the old scorer');
assert(read('default/modules/highCommand/hcUtils.js').indexOf('easeC') === -1, 'target selection does not read ease yet');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('attack-ease harness ok');
