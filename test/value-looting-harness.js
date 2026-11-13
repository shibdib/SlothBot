/*
 * Value-ranked looting: market price or tier, decay, and which pile wins.
 * Run: node test/value-looting-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/terminal',
    'default/modules/highCommand',
    'default/modules/spawning',
    'default/modules/bodies',
    'default/misc',
    'default/roles',
    'default/prototypes',
    'default/operations',
];

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_CATALYST = 'X';
global.RESOURCE_HYDROGEN = 'H';
global.RESOURCE_LEMERGIUM = 'L';
global.TIER_3_BOOSTS = ['XUH2O', 'XLHO2', 'XGHO2', 'ZZT3'];
global.TIER_2_BOOSTS = ['UH2O', 'LHO2'];
global.TIER_1_BOOSTS = ['UH', 'LO'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G', 'ZK', 'UL', 'OH'];
global.COMPRESSED_COMMODITIES = ['utrium_bar', 'ghodium_melt', 'battery'];
global.BASE_COMMODITIES = ['silicon'];
global.REGIONAL_5_COMMODITIES = ['device'];
global.HIGHER_COMMODITIES = ['composite'];

global.Game = {time: 1000};
global.MARKET_HISTORY = {};

const loot = require('../default/modules/lootValue');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function resetPrices() {
    global.Game = {time: 1000};
    global.MARKET_HISTORY = {};
    loot.clearPriceCache();
}

function row(mean, extra) {
    return {
        data: Object.assign({
            entries: 14,
            mean: String(mean),
            stdDev: '0',
            median: String(mean),
            avg: String(mean),
        }, extra || {}),
    };
}

function testTiers() {
    resetPrices();
    assert(loot.fallbackMultiplier('energy') === 1, 'energy is the baseline');
    assert(loot.fallbackMultiplier('H') < loot.fallbackMultiplier('L'), 'catalyst-side minerals beat H');
    assert(loot.fallbackMultiplier('L') < loot.fallbackMultiplier('power'), 'power beats a base mineral');
    assert(loot.fallbackMultiplier('power') < loot.fallbackMultiplier('ops'), 'ops beat power');
    assert(loot.fallbackMultiplier('ops') < loot.fallbackMultiplier('XUH2O'), 'T3 beats ops');
    assert(loot.fallbackMultiplier('utrium_bar') > loot.fallbackMultiplier('L'), 'a bar beats its raw mineral');
    assert(loot.fallbackMultiplier('device') > loot.fallbackMultiplier('XUH2O'), 'a rare commodity beats T3');
    assert(loot.fallbackMultiplier('composite') > loot.fallbackMultiplier('device'), 'higher commodities sit above regional 5');
    assert(loot.fallbackMultiplier('battery') > 1 && loot.fallbackMultiplier('battery') < loot.fallbackMultiplier('utrium_bar'),
        'a battery beats energy and loses to a mineral bar');
    assert(loot.fallbackMultiplier('ZZT3') === 250, 'an unlisted T3 still uses the tier list');
    assert(loot.fallbackMultiplier('mystery') === 6, 'an unknown resource still beats raw energy');
    assert(loot.unitValue('XUH2O') === 250, 'missing history uses the tier, not zero');
    assert(loot.unitValue('energy') === 1, 'missing energy history is 1');
}

function testMarketOverridesTier() {
    resetPrices();
    global.MARKET_HISTORY.energy = row(2);
    global.MARKET_HISTORY.XUH2O = row(10, {stdDev: '2', median: '9', avg: '9'});
    global.MARKET_HISTORY.H = row(0.01);
    loot.clearPriceCache();
    assert(loot.unitValue('XUH2O') === 11, 'listed ask is the mean plus half a standard deviation, got ' + loot.unitValue('XUH2O'));
    assert(loot.unitValue('H') === 0.01, 'a real mineral price replaces the tier');
    assert(loot.unitValue('power') === 120, 'a missing price scales off the energy ask, got ' + loot.unitValue('power'));
    const cached = loot.unitValue('power');
    global.MARKET_HISTORY.power = row(7);
    assert(loot.unitValue('power') === cached, 'a price stays cached inside the TTL');
    global.Game.time = 1000 + loot.PRICE_TTL;
    assert(loot.unitValue('power') === 7, 'after the TTL a new history row is read, got ' + loot.unitValue('power'));
}

function testBestResourceIgnoresInsertionOrder() {
    resetPrices();
    const carry = 50;
    const energyFirst = {energy: 2000, XUH2O: 10, H: 500};
    const boostFirst = {XUH2O: 10, energy: 2000, H: 500};
    assert(loot.bestResource(energyFirst, carry) === 'XUH2O', 'energy inserted first still loses to T3');
    assert(loot.bestResource(boostFirst, carry) === 'XUH2O', 'T3 wins from either key order');
    assert(loot.bestResource({energy: 2000, H: 10}, carry) === 'energy',
        'a speck of hydrogen loses to a full energy carry');
    assert(loot.bestResource({H: 1000, utrium_bar: 20}, carry) === 'utrium_bar',
        'bars beat a full carry of the raw mineral');
    assert(loot.bestResource({energy: 2000, ops: 20}, carry) === 'ops', 'ops beat raw energy');
    assert(loot.bestResource({L: 500, power: 40}, carry) === 'power', 'power beats lemergium');
    assert(loot.bestResource({energy: 5000, device: 1}, carry) === 'device', 'one rare commodity beats a full energy carry');
    assert(loot.storeLootScore({ops: 15}) > loot.storeLootScore({energy: 5000}),
        'a terminal of ops outranks a storage of energy');
}

function testDecay() {
    resetPrices();
    assert(loot.dropDecayTicks(50) === 50, 'a small drop loses one per tick');
    assert(loot.dropDecayTicks(1000) === 1000, '1000 lasts 1000 ticks at 1 per tick');
    assert(loot.dropDecayTicks(5000) === 1000, '5000 loses 5 per tick and lasts 1000');
    assert(loot.dropDecayTicks(1001) === 501, '1001 loses 2 per tick');
    assert(loot.dropDecayTicks(0) === 0, 'an empty drop is already gone');

    const stable = loot.lootScore({resource: 'XUH2O', amount: 10, carry: 50, range: 0});
    const dying = loot.lootScore({resource: 'XUH2O', amount: 10, carry: 50, range: 0, ticksLeft: 10});
    assert(dying > stable && dying < stable * 1.5, 'a dying pile is worth more, but not a new tier, got ' + dying + ' vs ' + stable);

    const crumb = loot.lootScore({resource: 'energy', amount: 20, carry: 50, range: 0, ticksLeft: 5});
    assert(crumb < stable, 'dying energy does not beat stable T3');

    const near = loot.lootScore({resource: 'energy', amount: 500, carry: 500, range: 1, ticksLeft: 400});
    const gone = loot.lootScore({resource: 'energy', amount: 500, carry: 500, range: 6, ticksLeft: 8});
    assert(near > gone, 'a pile that decays before the walk loses to one we can reach');
    assert(loot.lootScore({resource: 'XUH2O', amount: 10, carry: 50, range: 0, ticksLeft: 0}) === 0,
        'a pile with no ticks left is worth nothing');

    const picked = loot.pickBest([
        {id: 'stable', resource: 'XUH2O', amount: 10, range: 1, ticksLeft: null},
        {id: 'dying', resource: 'XUH2O', amount: 10, range: 1, ticksLeft: 20},
    ], {mode: 'operation', carry: 50, maxRange: 49});
    assert(picked && picked.id === 'dying', 'the same cargo prefers the pile that is about to vanish');

    const nearer = loot.pickBest([
        {id: 'far', resource: 'energy', amount: 200, range: 3, ticksLeft: null},
        {id: 'near', resource: 'energy', amount: 200, range: 1, ticksLeft: null},
    ], {mode: 'assigned', carry: 50, energyWaiting: false});
    assert(nearer && nearer.id === 'near', 'an equal pile prefers the nearer tile');
}

function testFieldGates() {
    resetPrices();
    const assigned = {mode: 'assigned', carry: 50, energyWaiting: false};
    const waiting = {mode: 'assigned', carry: 50, energyWaiting: true};
    const op = {mode: 'operation', carry: 50, maxRange: 49};

    assert(loot.pickBest([
        {id: 'h', resource: 'H', amount: 500, range: 1},
        {id: 't3', resource: 'XUH2O', amount: 5, range: 2},
    ], waiting).id === 't3', 'a live energy pad is left only for high-value cargo');
    assert(loot.pickBest([{id: 'h', resource: 'H', amount: 500, range: 1}], waiting) === null,
        'hydrogen is not a reason to leave a live pad');
    assert(loot.pickBest([{id: 't3', resource: 'XUH2O', amount: 5, range: 4}], assigned) === null,
        'assigned loot stays inside range 3');
    assert(loot.pickBest([{id: 'e', resource: 'energy', amount: 150, range: 2}], assigned).id === 'e',
        'energy of at least 100 is taken beside an empty pad');
    assert(loot.pickBest([{id: 'e', resource: 'energy', amount: 50, range: 1}], assigned) === null,
        'an energy crumb is left on the ground');
    assert(loot.pickBest([{id: 'h', resource: 'H', amount: 10, range: 1}], assigned) === null,
        'ten hydrogen is not worth the step');
    assert(loot.pickBest([{id: 'h', resource: 'H', amount: 500, range: 2}], assigned).id === 'h',
        'a real mineral pile is taken once the pad is empty');
    assert(loot.pickBest([{id: 't3', resource: 'XUH2O', amount: 1, range: 1}], assigned).id === 't3',
        'a single T3 is taken beside the pad');

    assert(loot.pickBest([{id: 'e', resource: 'energy', amount: 300, range: 10}], op) === null,
        'an operation does not cross the room for energy');
    assert(loot.pickBest([{id: 'e', resource: 'energy', amount: 300, range: 4}], op).id === 'e',
        'chunky energy is taken when it is close');
    assert(loot.pickBest([{id: 't3', resource: 'XUH2O', amount: 3, range: 30}], op).id === 't3',
        'an operation walks the room for T3');
    assert(loot.pickBest([{id: 'h', resource: 'H', amount: 10, range: 10}], op) === null,
        'an operation does not walk for a mineral crumb');
    assert(loot.pickBest([{id: 'bar', resource: 'utrium_bar', amount: 4, range: 20}], op).id === 'bar',
        'an operation walks for bars');
}

function testMarksAndDispatch() {
    resetPrices();
    assert(loot.storeWorthMarking({XUH2O: 50}) === true, 'a T3 store is worth marking');
    assert(loot.storeWorthMarking({energy: 10}) === false, 'ten energy is not a loot room');
    assert(loot.storeWorthMarking({energy: 200}) === true, 'a 200 energy store is worth a haul');
    assert(loot.storeWorthMarking({L: 100}) === true, 'a pile of lemergium is worth marking');
    assert(loot.storeWorthMarking({L: 50}) === false, 'fifty lemergium is still a crumb');
    assert(loot.roomHasHighValueLoose(
        [{store: {energy: 5000}}],
        [{store: {H: 20}}]
    ) === false, 'energy and hydrogen ruins are not high-value loot');
    assert(loot.roomHasHighValueLoose(null, [{store: {power: 100}}]) === true, 'a power tombstone is high-value loot');
    assert(loot.roomHasHighValueLoose([{store: {utrium_bar: 30}}], []) === true, 'a bar ruin is high-value loot');
    assert(loot.roomHasHighValueLoose([{store: {XUH2O: 5}}], []) === true, 'a T3 ruin is high-value loot');

    assert(loot.pileWorth({energy: 1000}) !== null, 'a stronghold energy pile is worth hauling');
    assert(loot.pileWorth({energy: 10}) === null, 'a stronghold energy crumb is not');
    assert(loot.pileWorth({XUH2O: 5}) !== null, 'stronghold T3 is worth hauling');
    assert(loot.pileWorth({H: 10}) === null, 'stronghold hydrogen crumb is not');
    const ranked = loot.pileWorth({energy: 5000, ops: 10, H: 400});
    assert(ranked && ranked.resource === 'ops', 'a mixed stronghold store is ranked ops first, got ' + (ranked && ranked.resource));

    assert(loot.allowExitLink({energy: 100}) === true, 'pure energy may use the exit link');
    assert(loot.allowExitLink({energy: 100, ops: 1}) === false, 'mixed cargo never uses the exit link');
    assert(loot.allowExitLink({ops: 5}) === false, 'ops never use the exit link');
    assert(loot.allowExitLink({}) === false, 'an empty creep has nothing for the link');
    assert(loot.allowExitLink({
        energy: 40,
        getUsedCapacity() { return 40; },
    }) === true, 'a store object of only energy may use the link');
    assert(loot.allowExitLink({
        energy: 40,
        ops: 2,
        getUsedCapacity() { return 42; },
    }) === false, 'used capacity above energy blocks the link');

    const lootIntel = {loot: true};
    assert(loot.shouldDispatchLoot(lootIntel, {linear: 3}) === true, 'a nearby loot room gets a hauler');
    assert(loot.shouldDispatchLoot(lootIntel, {linear: 6}) === false, 'a far loot room does not');
    assert(loot.shouldDispatchLoot(lootIntel, {linear: 2, mine: true}) === false, 'we do not rob ourselves');
    assert(loot.shouldDispatchLoot({loot: true, owner: 'bob'}, {linear: 1}) === false, 'an owned room is not auto-robbed');
    assert(loot.shouldDispatchLoot({loot: true, threatLevel: 2}, {linear: 1}) === false, 'a threatened room is not auto-robbed');
    assert(loot.shouldDispatchLoot({loot: true}, {linear: 1, myReservation: true}) === false,
        'our own remote is already hauled');
    assert(loot.shouldDispatchLoot({loot: true, towers: 1}, {linear: 1, manual: true}) === false,
        'a robbery flag does not send civilians into towers');
    assert(loot.shouldDispatchLoot({loot: true, sk: true}, {manual: true}) === false, 'SK stays off the hauler list');
    assert(loot.shouldDispatchLoot({loot: true}, {manual: true, armed: true}) === false, 'a live armed hostile blocks the flag');
    assert(loot.shouldDispatchLoot({loot: true}, {manual: true, friendly: true}) === false, 'a robbery flag does not hit an ally');
    assert(loot.shouldDispatchLoot(null, {manual: true}) === true, 'a manual flag with no intel still queues once it is safe');
    assert(loot.shouldDispatchLoot({}, {linear: 1}) === false, 'no loot flag means no hauler');

    assert(loot.skipOpportunistic('W1N1', null, true) === true, 'intel SK blocks wandering');
    assert(loot.skipOpportunistic('W1N1', 'robbery', true) === false, 'an explicit robbery may enter SK');
    global.isSourceKeeperRoomName = (name) => name === 'SK';
    global.isSectorCenterRoomName = (name) => name === 'CENTER';
    assert(loot.skipOpportunistic('SK', null, false) === true, 'a keeper room name blocks wandering');
    assert(loot.skipOpportunistic('CENTER', null, false) === true, 'a sector center blocks wandering');
    assert(loot.skipOpportunistic('W3N3', null, false) === false, 'a normal remote can scoop beside the pad');
    assert(loot.skipOpportunistic('SK', 'roomDenial', false) === false, 'a stronghold hauler is not wandering');
}

function testWiring() {
    const hauler = fs.readFileSync(path.join(ROOT, 'default/roles/role.remoteHauler.js'), 'utf8');
    const cleaner = fs.readFileSync(path.join(ROOT, 'default/roles/role.cleaner.js'), 'utf8');
    const stronghold = fs.readFileSync(path.join(ROOT, 'default/operations/operation.stronghold.js'), 'utf8');
    const spawn = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnGlobal.js'), 'utf8');
    const room = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.room.js'), 'utf8');
    assert(hauler.indexOf("require('lootValue')") !== -1, 'the remote hauler uses the shared ranker');
    assert(hauler.indexOf('bestResource') !== -1, 'abandoned stores pick by value');
    assert(hauler.indexOf('fieldLoot') !== -1, 'field loot is a hauler step');
    assert(hauler.indexOf('allowExitLink') !== -1, 'drop off asks before using the exit link');
    assert(hauler.indexOf('skipOpportunistic') !== -1, 'SK rooms stay out of opportunistic loot');
    assert(cleaner.indexOf('storeLootScore') !== -1, 'cleaners open the richer store first');
    assert(stronghold.indexOf('pileWorth') !== -1, 'strongholds rank the loot pile');
    assert(spawn.indexOf("case 'robbery':") !== -1, 'a robbery flag queues haulers');
    assert(room.indexOf('roomHasHighValueLoose') !== -1, 'intel loot includes high-value ruins and tombstones');
    assert(room.indexOf('storeWorthMarking') !== -1, 'intel loot ignores a crumb of store');
}

testTiers();
testMarketOverridesTier();
testBestResourceIgnoresInsertionOrder();
testDecay();
testFieldGates();
testMarksAndDispatch();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('value-looting-harness ok');
