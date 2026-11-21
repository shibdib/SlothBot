/*
 * Commodity miners: 1 per deposit (2 on a long walk), expired or
 * recycling-only deposits are dropped, and no new resource type opens
 * without work or stock. No Screeps VM. Run: node test/commodity-miners-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DE = require(path.join(ROOT, 'default/modules/module.depositEconomics.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Miner count by walk length.
assert(DE.commodityMinerCount(1) === 1, 'short walk gets 1 miner');
assert(DE.commodityMinerCount(DE.COMMODITY_LONG_WALK_DIST - 1) === 1, 'just under the long walk line gets 1 miner');
assert(DE.commodityMinerCount(DE.COMMODITY_LONG_WALK_DIST) === 2, 'long walk gets 2 miners');
assert(DE.commodityMinerCount(99) === 2, 'unknown distance (99) gets 2 miners');

// spawnGlobal must use the helper, not a fixed 3.
const spawnSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnGlobal.js'), 'utf8');
const caseStart = spawnSrc.indexOf("case 'commodity':");
const caseEnd = caseStart >= 0 ? spawnSrc.indexOf("case 'mineral':", caseStart) : -1;
const commodityBlock = caseStart >= 0 && caseEnd > caseStart ? spawnSrc.slice(caseStart, caseEnd) : '';
assert(/commodityMinerCount\(/.test(commodityBlock), 'spawnGlobal commodity case sizes miners with commodityMinerCount');
assert(!/numberNeeded:\s*3\b/.test(commodityBlock), 'spawnGlobal commodity case must not queue numberNeeded: 3');

// mineral shares the commodity miner sizing; it must not keep a fixed 3.
const mineralStart = spawnSrc.indexOf("case 'mineral':");
const mineralEnd = mineralStart >= 0 ? spawnSrc.indexOf("case 'power':", mineralStart) : -1;
const mineralBlock = mineralStart >= 0 && mineralEnd > mineralStart ? spawnSrc.slice(mineralStart, mineralEnd) : '';
assert(/commodityMinerCount\(/.test(mineralBlock), 'spawnGlobal mineral case sizes miners with commodityMinerCount');
assert(!/numberNeeded:\s*3\b/.test(mineralBlock), 'spawnGlobal mineral case must not queue numberNeeded: 3');

// Recycling flag: commodityMinersByRoom must read creep.memory.recycling
// (the field set by recycleCreep in prototype.creep.js), not a `recycle` typo.
// No new export is added; this is a source check on hcAuxiliaryOps.js.
const auxSrc = fs.readFileSync(path.join(ROOT, 'default/modules/highCommand/hcAuxiliaryOps.js'), 'utf8');
assert(/if \(c\.memory\.recycling\) rec\.recycling\+\+;/.test(auxSrc), 'commodityMinersByRoom counts c.memory.recycling');
assert(!/c\.memory\.recycle\)/.test(auxSrc), 'commodityMinersByRoom must not read c.memory.recycle');

const fullBucket = {bucket: 10000, roomCount: 1};

// Expired deposit is not staffed.
const expiredAdd = DE.planTeams(
    [{room: 'E1N1', resource: 'biomass', cooldown: 0, ticksToDecay: 0, dist: 2}],
    [],
    Object.assign({stocks: {biomass: 0}}, fullBucket)
);
assert(expiredAdd.add.length === 0, 'expired deposit is not restaffed');

// Expired existing team is dropped.
const expiredDrop = DE.planTeams(
    [{room: 'E1N1', resource: 'biomass', cooldown: 0, ticksToDecay: 0, dist: 2}],
    ['E1N1'],
    Object.assign({stocks: {biomass: 0}}, fullBucket)
);
assert(expiredDrop.drop.indexOf('E1N1') >= 0, 'expired existing team is dropped');

// Recycling-only deposit is dropped, not restaffed.
const recycling = DE.planTeams(
    [{room: 'E2N2', resource: 'biomass', cooldown: 0, ticksToDecay: 40000, dist: 2, minersLive: 2, minersRecycling: 2}],
    ['E2N2'],
    Object.assign({stocks: {biomass: 5000}}, fullBucket)
);
assert(recycling.drop.indexOf('E2N2') >= 0, 'recycling-only deposit is dropped');
assert(recycling.keep.indexOf('E2N2') < 0 && recycling.add.indexOf('E2N2') < 0,
    'recycling-only deposit is not restaffed');

// Control: same deposit with a working miner keeps its team.
const working = DE.planTeams(
    [{room: 'E2N2', resource: 'biomass', cooldown: 0, ticksToDecay: 40000, dist: 2, minersLive: 2, minersRecycling: 1}],
    ['E2N2'],
    Object.assign({stocks: {biomass: 5000}}, fullBucket)
);
assert(working.keep.indexOf('E2N2') >= 0, 'deposit with a working miner keeps its team');

// No brand-new resource type at zero stock.
const newType = DE.planTeams(
    [{room: 'E3N3', resource: 'mist', cooldown: 0, ticksToDecay: 40000, dist: 2}],
    [],
    Object.assign({stocks: {mist: 0}}, fullBucket)
);
assert(newType.add.length === 0, 'no new resource type opens at zero stock');

// Same type opens once it has meaningful stock.
const stockedType = DE.planTeams(
    [{room: 'E3N3', resource: 'mist', cooldown: 0, ticksToDecay: 40000, dist: 2}],
    [],
    Object.assign({stocks: {mist: DE.NEW_TYPE_MIN_STOCK}}, fullBucket)
);
assert(stockedType.add.indexOf('E3N3') >= 0, 'new resource type opens once stock is meaningful');

// Existing biomass team continues with zero stock (type already worked).
const continuing = DE.planTeams(
    [{room: 'E4N4', resource: 'biomass', cooldown: 0, ticksToDecay: 40000, dist: 2}],
    ['E4N4'],
    Object.assign({stocks: {biomass: 0}}, fullBucket)
);
assert(continuing.keep.indexOf('E4N4') >= 0, 'existing biomass team may continue at zero stock');

if (failed) {
    console.error(failed + ' failed');
    console.error('commodity-miners-harness: FAIL');
    process.exit(1);
}
console.log('commodity-miners-harness: PASS');
process.exit(0);
