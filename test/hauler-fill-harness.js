/*
 * Burst second hauler and the chained extension fill.
 * No Screeps VM. Run: node test/hauler-fill-harness.js
 */
'use strict';

const path = require('path');

const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let i = 0; i < SCREEPS_DIRS.length; i++) {
    if (global[SCREEPS_DIRS[i]] == null) global[SCREEPS_DIRS[i]] = i + 1;
}

const hub = require(path.join(__dirname, '../default/modules/spawning/spawnHub.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function mature(over) {
    return Object.assign({
        hasStorage: true,
        level: 8,
        energyAvailable: 3900,
        energyCapacityAvailable: 3900,
        recovery: false,
        energyRecovery: false,
        starved: false,
        lowPower: false,
    }, over);
}

function ext(id, x, y) {
    return {id: id, pos: {x: x, y: y}, structureType: 'extension'};
}

// --- burst count -----------------------------------------------------------

assert(hub.haulerBurstCount(mature()) === 1, 'a full bank stays at one hauler');
assert(hub.haulerBurstCount(mature({energyAvailable: 3700})) === 1,
    'a small hole is not a second body');
assert(hub.haulerBurstCount(mature({energyAvailable: 3100})) === 1,
    'one hauler load of deficit stays at the steady cap');

const ratioLine = Math.floor(3900 * hub.HAULER_BURST_RATIO);
assert(hub.haulerBurstCount(mature({energyAvailable: ratioLine})) === 2,
    'at 60% of an RCL8 bank the tender is hired');
assert(hub.haulerBurstCount(mature({energyAvailable: ratioLine + 1})) === 1,
    'one energy above 60% stays at one hauler');
assert(hub.haulerBurstCount(mature({energyAvailable: 2000})) === 2,
    'a multi-spawn wave opens the second hauler');

assert(hub.haulerBurstCount(mature({
    energyCapacityAvailable: 2000,
    energyAvailable: 1100,
})) === 1, 'a hole under 1000 energy does not hire the tender');
assert(hub.haulerBurstCount(mature({
    energyCapacityAvailable: 2000,
    energyAvailable: 1000,
})) === 2, 'a 1000 energy hole on a mature bank hires the tender');

assert(hub.haulerBurstCount(mature({energyAvailable: 2000, energyRecovery: true})) === 1,
    'Memory._energyRecovery keeps the steady cap');
assert(hub.haulerBurstCount(mature({energyAvailable: 2000, starved: true})) === 1,
    'energy starvation keeps the steady cap');
assert(hub.haulerBurstCount(mature({energyAvailable: 2000, recovery: true})) === 1,
    'spawn recovery keeps the steady cap');
assert(hub.haulerBurstCount(mature({energyAvailable: 2000, lowPower: true})) === 1,
    'a full room does not pay for a second hauler');
assert(hub.haulerBurstCount(mature({energyAvailable: 2000, hasStorage: false})) === 1,
    'no storage stays at one');
assert(hub.haulerBurstCount(mature({energyAvailable: 2000, level: 5})) === 1,
    'below RCL 6 stays at one');
assert(hub.haulerBurstCount(mature({
    energyAvailable: 400,
    energyCapacityAvailable: 1800,
    level: 6,
})) === 1, 'a bank under 2000 capacity stays at one');
assert(hub.haulerBurstCount(null) === 1, 'missing signals stay at one');
assert(hub.HAULER_BURST_MIN_LEVEL === 6, 'the burst starts at RCL 6');
assert(hub.HAULER_BURST_DEFICIT === 1000, 'the deficit floor is one fat load');

// --- tender lifetime -------------------------------------------------------

function hauler(name, born, over) {
    return Object.assign({
        name: name,
        spawning: false,
        memory: {role: 'hauler', _eb: born},
    }, over);
}

const veteran = hauler('hau100', 10);
const tender = hauler('hau200', 80);
assert(hub.burstTenderRole(veteran, [veteran, tender], true) === 'keep',
    'the older hauler keeps working during the burst');
assert(hub.burstTenderRole(tender, [veteran, tender], true) === 'burst',
    'the newer hauler is the tender while the bank is lagging');
assert(hub.burstTenderRole(tender, [veteran, tender], false) === 'retire',
    'the tender recycles once the hole closes');
assert(hub.burstTenderRole(veteran, [veteran, tender], false) === 'keep',
    'the veteran stays when the tender leaves');
assert(hub.burstTenderRole(tender, [tender], false) === 'keep',
    'the last hauler is not recycled');
assert(hub.burstTenderRole(tender, [veteran, hauler('hau201', 90, {spawning: true}), tender], false) === 'retire',
    'a spawning body does not count as the tender');
const recycling = hauler('hau150', 40, {memory: {role: 'hauler', _eb: 40, recycling: true}});
assert(hub.burstTenderRole(veteran, [veteran, recycling], false) === 'keep',
    'a hauler already recycling is not a second live body');
const sameTick = hauler('hau300', 80);
assert(hub.burstTenderRole(sameTick, [tender, sameTick], false) === 'retire',
    'the same spawn tick retires the later name');
assert(hub.burstTenderRole(tender, [tender, sameTick], false) === 'keep',
    'the same spawn tick keeps the earlier name');

// --- chained fill ----------------------------------------------------------

const hubTile = {x: 25, y: 25};
const origin = {x: 27, y: 25};
const hubExt = ext('hub', 26, 25);
const clusterA = ext('a', 28, 25);
const clusterB = ext('b', 29, 25);
const clusterC = ext('c', 29, 26);
const far = ext('far', 10, 10);
const structures = [hubExt, clusterA, clusterB, clusterC, far];

const uncovered = hub.planHaulerFillStep(origin, structures, hubTile, false, []);
assert(uncovered.targetId === 'hub',
    'without a hub manager the nearest extension is the hub tile');

const first = hub.planHaulerFillStep(origin, structures, hubTile, true, []);
assert(first.targetId === 'a', 'the tour starts at the nearest extension outside the hub');
assert(first.queue.join(',') === 'a,b,c',
    'nearby cluster extensions are ordered nearest-next: ' + first.queue.join(','));
assert(first.queue.indexOf('hub') === -1, 'the hub-covered extension is not in the queue');
assert(first.queue.indexOf('far') === -1, 'the far extension waits until the pocket is done');

const still = hub.planHaulerFillStep(origin, structures, hubTile, true, first.queue);
assert(still.targetId === 'a' && still.queue.join(',') === 'a,b,c',
    'a live queue is not rebuilt into a new global search');

const closer = ext('z', 27, 26);
const held = hub.planHaulerFillStep(origin, [hubExt, closer, clusterA, clusterB, clusterC, far], hubTile, true, first.queue);
assert(held.targetId === 'a', 'a newly hungry neighbor does not jump the cached pocket');

const second = hub.planHaulerFillStep({x: 28, y: 25}, [hubExt, clusterB, clusterC, far], hubTile, true, first.queue);
assert(second.targetId === 'b', 'a full extension is dropped and the next cluster tile is next');
assert(second.queue.join(',') === 'b,c', 'the rest of the pocket stays in order');

const third = hub.planHaulerFillStep({x: 29, y: 25}, [hubExt, clusterC, far], hubTile, true, second.queue);
assert(third.targetId === 'c' && third.queue.join(',') === 'c', 'the pocket finishes on the last neighbor');

const after = hub.planHaulerFillStep({x: 29, y: 26}, [hubExt, far], hubTile, true, third.queue);
assert(after.targetId === 'far', 'the next pocket starts only after the cluster is done');
assert(after.queue.join(',') === 'far', 'the hub tile is still skipped on the rebuild');

const gap = hub.orderExtensionFill({x: 10, y: 10}, [
    ext('near', 11, 10),
    ext('gap', 14, 10),
]);
assert(gap.join(',') === 'near', 'a 3-tile gap ends the pocket: ' + gap.join(','));

const row = [];
for (let i = 0; i < 10; i++) row.push(ext('e' + i, 10 + i, 20));
const limited = hub.orderExtensionFill({x: 10, y: 20}, row);
assert(limited.length === hub.FILL_QUEUE_LIMIT, 'the cached tour stays short');
assert(limited[0] === 'e0' && limited[7] === 'e7', 'the short tour is the near end of the row');

const stale = hub.stepExtensionFill(origin, [clusterA, clusterB, far], ['gone', 'a', 'b']);
assert(stale.target && stale.target.id === 'a' && stale.queue.join(',') === 'a,b',
    'a dead id is dropped without jumping to the far extension');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('hauler-fill-harness ok');
