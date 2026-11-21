/*
 * Deposit team decisions. No Screeps VM.
 * Run: node test/deposit-economics-harness.js
 */

'use strict';

const econ = require('../default/modules/module.depositEconomics');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(econ.sectorKey('E23S45') === 'E2S4', 'east/south room lands in its 10-band');
assert(econ.sectorKey('E29S41') === 'E2S4', 'rooms in the same band share a sector');
assert(econ.sectorKey('E30S41') === 'E3S4', 'the next highway starts a new band');
assert(econ.sectorKey('W5N12') === 'W0N1', 'west/north keeps its own letters');
assert(econ.sectorKey('E0S0') !== econ.sectorKey('W0N0'), 'E0 and W0 are not one sector');

assert(econ.bucketSlack(10000) === 10, 'a full bucket may farm 10 above the average');
assert(econ.bucketSlack(5000) === 0, 'half a bucket stops at the average');
assert(econ.bucketSlack(0) === -10, 'an empty bucket only farms under the average');
assert(econ.bucketSlack(8000) === 6, 'slack scales linearly with the bucket');

assert(econ.cooldownLine(40, 10000, null) === 50, 'line is the sector average plus slack');
assert(econ.cooldownLine(40, 10000, 40000) === 40, 'an aging deposit lowers the line');
assert(econ.cooldownLine(40, 10000, 50000) === 50, 'a fresh deposit pays no age penalty');

assert(econ.stockLimit(25) === 750000, '30k per room across 25 rooms');
assert(econ.stockLimit(1) === 30000, 'one room still stops at 30k');
assert(econ.overstocked(750000, 25) === true, 'the cap is inclusive');
assert(econ.overstocked(749999, 25) === false, 'one under the cap is still open');

const fresh = {cooldown: 0, sectorAvg: 80, bucket: 0, ticksToDecay: null, stock: 0, roomCount: 25};
assert(econ.keepsTeam(fresh) === true, 'cooldown 0 still gets a team');
const hot = {cooldown: 40, sectorAvg: 40, bucket: 0, ticksToDecay: null, stock: 0, roomCount: 25};
assert(econ.keepsTeam(hot) === false, 'an empty bucket stops a deposit at the average');
const richBucket = {cooldown: 45, sectorAvg: 40, bucket: 10000, ticksToDecay: null, stock: 0, roomCount: 25};
assert(econ.keepsTeam(richBucket) === true, 'a full bucket farms a little above the average');
const aged = {cooldown: 45, sectorAvg: 40, bucket: 10000, ticksToDecay: 40000, stock: 0, roomCount: 25};
assert(econ.keepsTeam(aged) === false, 'age pulls a full-bucket deposit back under the line');
const stuffed = {cooldown: 0, sectorAvg: 0, bucket: 10000, ticksToDecay: null, stock: 750000, roomCount: 25};
assert(econ.keepsTeam(stuffed) === false, '30k per room stops even a fresh deposit');

assert(econ.teamSlots(0) === 1, 'empty bucket keeps one team');
assert(econ.teamSlots(1999) === 1, 'under 2000 stays at one team');
assert(econ.teamSlots(2000) === 2, '2000 opens a second team');
assert(econ.teamSlots(5000) === 3, '5000 opens a third team');
assert(econ.teamSlots(8000) === 4, '8000 is the cap');

function dep(room, cooldown, dist, extra) {
    return Object.assign({
        room, resource: 'silicon', cooldown, ticksToDecay: null, dist, blocked: false,
    }, extra || {});
}

const many = [
    dep('E21S41', 5, 2),
    dep('E22S42', 8, 3),
    dep('E23S43', 12, 4),
    dep('E24S44', 15, 5),
    dep('E25S45', 18, 6),
];
const open = econ.planTeams(many, [], {bucket: 10000, roomCount: 10, stocks: {silicon: econ.NEW_TYPE_MIN_STOCK}});
assert(open.add.length === 4, 'a full bucket starts four teams, not every deposit');
assert(open.add[0] === 'E21S41', 'the coolest deposit is first');
assert(open.add.indexOf('E25S45') === -1, 'the fifth deposit waits for a free slot');

const allRooms = many.map((row) => row.room);
const kept = econ.planTeams(many, allRooms, {bucket: 10000, roomCount: 10, stocks: {silicon: 0}});
assert(kept.keep.indexOf('E22S42') !== -1, 'an existing cool team stays');
assert(kept.keep.indexOf('E25S45') === -1, 'the hottest existing team loses the slot');
assert(kept.drop.indexOf('E25S45') !== -1, 'the dropped team is named');
assert(kept.add.length === 0, 'no new team starts while existing ones fill the cap');
assert(kept.keep.length === 4, 'four existing teams remain');

const far = econ.planTeams([dep('E21S41', 0, 9)], [], {bucket: 10000, roomCount: 4, stocks: {}});
assert(far.add.length === 0, 'past 8 rooms does not start a team');

const stocked = econ.planTeams(
    [dep('E21S41', 0, 1), dep('E22S42', 0, 1, {resource: 'metal'})],
    ['E21S41'],
    {bucket: 10000, roomCount: 2, stocks: {silicon: 60000, metal: 0}}
);
assert(stocked.drop.indexOf('E21S41') !== -1, 'a stocked resource sends its team home');
assert(stocked.add.indexOf('E22S42') === -1, 'an unworked metal type at zero stock does not start');

const metalStocked = econ.planTeams(
    [dep('E21S41', 0, 1), dep('E22S42', 0, 1, {resource: 'metal'})],
    ['E21S41'],
    {bucket: 10000, roomCount: 2, stocks: {silicon: 60000, metal: econ.NEW_TYPE_MIN_STOCK}}
);
assert(metalStocked.add.indexOf('E22S42') !== -1, 'another resource starts once its stock is meaningful');

const withBlocked = [
    dep('E21S41', 20, 2),
    dep('E22S42', 0, 2, {blocked: true}),
];
const blockedAvg = econ.planTeams(withBlocked, [], {bucket: 10000, roomCount: 4, stocks: {silicon: 0}});
assert(blockedAvg.add.length === 0, 'a blocked neighbor lowers the sector line enough to wait');
assert(blockedAvg.sectorAvg.E2S4 === 10, 'blocked deposits still count in the sector average');

const frozen = econ.planTeams(many, ['E21S41', 'E29S49'], {bucket: 10000, roomCount: 4, stocks: {silicon: econ.NEW_TYPE_MIN_STOCK}, freezeAdds: true});
assert(frozen.add.length === 0, 'a paused empire does not start teams');
assert(frozen.keep.indexOf('E21S41') !== -1, 'a paused empire keeps a team that still qualifies');
assert(frozen.drop.indexOf('E29S49') !== -1, 'a paused empire still drops a team that is gone');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('deposit economics harness ok');
