/*
 * Work-tile heal sizing, matched first launch, safe-mode pullback.
 * Run: node test/quad-phase4-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const tile = require(path.join(ROOT, 'default/modules/siegeTile.js'));
const pick = require(path.join(ROOT, 'default/modules/siegePick.js'));
const shape = require(path.join(ROOT, 'default/modules/siegeSquad.js'));
const reserve = require(path.join(ROOT, 'default/modules/siegeReserve.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadBoosts() {
    global.TOUGH = 'tough';
    global.HEAL = 'heal';
    global.RANGED_ATTACK = 'ranged_attack';
    global.MOVE = 'move';
    global.ATTACK = 'attack';
    global.WORK = 'work';
    global.HEAL_POWER = 12;
    global.TOWER_POWER_ATTACK = 600;
    global.BODYPART_COST = {
        move: 50, heal: 250, ranged_attack: 150, tough: 10, attack: 80, work: 100,
    };
    global.BOOSTS = {
        heal: {XLHO2: {heal: 4}, LHO2: {heal: 3}, LO: {heal: 2}},
        tough: {XGHO2: {damage: 0.3}, GHO2: {damage: 0.5}, GO: {damage: 0.7}},
        move: {XZHO2: {fatigue: 4}, ZHO2: {fatigue: 3}, ZO: {fatigue: 2}},
    };
    global.BOOST_USE = {
        heal: ['XLHO2', 'LHO2', 'LO'],
        tough: ['XGHO2', 'GHO2', 'GO'],
        move: ['XZHO2', 'ZHO2', 'ZO'],
    };
    global.STOCK = {};
    global.INTEL = {E37S12: {name: 'E37S12', towers: 6}};
    global.Memory = {targetRooms: {E37S12: {}}, _siegeFizzle: {}};

    const file = path.join(ROOT, 'default/modules/bodies/bodySiegeBoosts.js');
    let src = fs.readFileSync(file, 'utf8');
    src = src.replace(
        "require('termKeep')",
        '({warehouseAmount(room, res) { return (global.STOCK && global.STOCK[res]) || 0; }})'
    );
    const mod = {exports: {}};
    vm.runInThisContext(
        '(function (exports, require, module) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, function (name) {
        if (name === 'siegeTile') return tile;
        throw new Error('unexpected require ' + name);
    }, mod);
    return mod.exports;
}

function healerGen(energy) {
    return {
        room: {name: 'E37S16'},
        energyAmount: energy,
        creepInfo: {destination: 'E37S12', operation: 'roomDenial', misc: {boosts: ['heal', 'move']}},
    };
}

function testWorkTileSizing() {
    const api = loadBoosts();
    global.STOCK = {XLHO2: 100000, XZHO2: 500};
    global.Memory.targetRooms.E37S12.workTile = undefined;
    global.Memory._siegeFizzle = {};
    global.INTEL.E37S12 = {name: 'E37S12', towers: 6};

    assert(api.closeTowerDump(global.INTEL.E37S12) === 3600, 'six towers are still a 3600 close dump');
    const close = healerGen(10000);
    assert(api.checkForNeededHeal(close, 1, 1, false, 0, 1) === false, 'the close dump does not fit one body');

    global.Memory.targetRooms.E37S12.workTile = {dmg: 900, x: 2, y: 20};
    assert(tile.healTarget('E37S12') === 1125, 'a range-10 tile is 900 / 0.8, not 3600, got ' + tile.healTarget('E37S12'));
    assert(api.getSiegeTowerDamage(global.INTEL.E37S12, 'E37S12') === 1125, 'heal sizing reads the margined tile');
    const sized = healerGen(10000);
    const heals = api.checkForNeededHeal(sized, 1, 1, false, 0, 1);
    assert(heals === 24, 'the work tile fits 24 T3 heal, got ' + heals);

    global.Memory._siegeFizzle.E37S12 = {n: 3, tiles: '2,20'};
    assert(tile.marginFor(3) === 0.5, 'three fizzles floor the margin at 0.5');
    assert(tile.healTarget('E37S12') === 1800, 'the same tile tightens to 1800, got ' + tile.healTarget('E37S12'));
    const tight = healerGen(10000);
    assert(api.checkForNeededHeal(tight, 1, 1, false, 0, 1) === false, 'the tightened margin no longer fits');

    const move = healerGen(10000);
    const sizedMove = api.checkForNeededMove(move, 4);
    assert(sizedMove.boost === 'XZHO2' && sizedMove.factor === 4 && sizedMove.moveParts === 10, 'stocked XZHO2 keeps 10 MOVE, got ' + JSON.stringify(sizedMove));
    const quad = reserve.waveNeed('dismantle', 4);
    assert(quad.XZHO2 >= 10 * 30 * 4, 'the reservation covers 10 MOVE on each of 4 bodies, got ' + quad.XZHO2);
}

function testTierGate() {
    const matched = {move: 3, heal: 3, weapon: 3};
    const mixed = {move: 2, heal: 3, weapon: 3};
    const low = {move: 2, heal: 2, weapon: 2};
    const tough = {towers: 6, dump: 1125};
    assert(shape.firstLaunchOk(Object.assign({tiers: matched, waves: 0}, tough)) === true, 'matched T3 may launch');
    assert(shape.firstLaunchOk(Object.assign({tiers: mixed, waves: 0}, tough)) === false, 'mixed tiers do not launch');
    assert(shape.firstLaunchOk(Object.assign({tiers: low, waves: 0}, tough)) === false, 'under-tiered T2 does not launch');
    assert(shape.firstLaunchOk(Object.assign({tiers: mixed, waves: 1}, tough)) === true, 'a later wave is not held to the match');
    assert(shape.firstLaunchOk({tiers: low, waves: 0, towers: 1, dump: 400}) === true, 'a quiet room does not use the gate');
    assert(shape.toughRoom({boosted: true, towers: 1, dump: 400}) === true, 'operated defense is a tough room');
    assert(shape.firstLaunchOk({tiers: mixed, waves: 0, boosted: true, towers: 1}) === false, 'boosted defense refuses a mixed first wave');

    const bodies = [
        [{type: 'heal', boost: 'XLHO2'}, {type: 'move', boost: 'XZHO2'}],
        [{type: 'work', boost: 'ZH2O'}, {type: 'move', boost: 'XZHO2'}],
    ];
    const tiers = shape.bodyTiers(bodies);
    assert(tiers.heal === 3 && tiers.move === 3 && tiers.weapon === 2, 'the weakest weapon part sets the tier, got ' + JSON.stringify(tiers));
    assert(shape.fullT3Breach(tiers) === false, 'T2 work is not a full T3 breach');
}

function testSafeHoldAndPoke() {
    const pad = {x: 12, y: 20, roomName: 'E37S11'};
    const inside = pick.safeHoldOrder({
        quad: true, inRoom: true, live: 0, now: 100,
        intel: {safemode: 5000, safeModeAvailable: 1},
        setupPos: pad,
    });
    assert(inside.hold === true && inside.pad === pad, 'a quad in safe mode withdraws to the setup pad, got ' + JSON.stringify(inside));
    assert(inside.plan === 'wait', 'live or cached safe mode waits, got ' + inside.plan);

    const parked = pick.safeHoldOrder({
        quad: true, inRoom: false, holding: true, now: 6000,
        intel: {safemode: 5000, safeModeAvailable: 2},
        setupPos: pad,
    });
    assert(parked.hold === true && parked.plan === 'poke', 'after safe mode, charges still hold the quad, got ' + parked.plan);

    const release = pick.safeHoldOrder({
        quad: true, inRoom: false, holding: true, now: 9000,
        intel: {safemode: 0, safeModeAvailable: 0},
        setupPos: pad,
    });
    assert(release.hold === false && release.plan === 't3', 'no charges lets the T3 wave enter');

    const solo = pick.safeHoldOrder({
        quad: false, inRoom: true, live: 400, now: 100,
        intel: {safemode: 5000},
    });
    assert(solo.hold === false, 'a solo poke is not pulled as a quad');

    const spawnTile = [{structureType: 'rampart'}, {structureType: 'spawn'}];
    const wall = [{structureType: 'constructedWall'}];
    assert(shape.mayBreachTile(spawnTile, {move: 1, heal: 1, weapon: 1}, true) === false, 'a poke does not breach a spawn rampart');
    assert(shape.mayBreachTile(spawnTile, {move: 2, heal: 3, weapon: 3}, false) === false, 'a mixed wave does not breach a spawn rampart');
    assert(shape.mayBreachTile(spawnTile, {move: 3, heal: 3, weapon: 3}, false) === true, 'a matched T3 breach may open the spawn rampart');
    assert(shape.mayBreachTile(wall, null, true) === true, 'a poke may still open a wall');
}

function testWiring() {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const boosts = read('default/modules/bodies/bodySiegeBoosts.js');
    assert(boosts.indexOf('healTarget') !== -1 && boosts.indexOf('damageFor') !== -1, 'heal sizing uses the planned tile');
    assert(boosts.indexOf('t3Factor >= 4') !== -1, 'stocked T3 move still forces the 10 MOVE shape');
    const role = read('default/roles/role.longbowSquad.js');
    assert(role.indexOf('quadSafeHold') !== -1 && role.indexOf('goSetupPad') !== -1, 'safe mode walks the quad to the setup pad');
    assert(role.indexOf('firstWaveTierBlocked') !== -1, 'the first wave is gated on matching tiers');
    assert(role.indexOf('mayChip') !== -1, 'squad shots skip a spawn rampart on a poke');
    assert(role.indexOf('_siegeOldTank') !== -1, 'the old tank rollback is still in place');
    const squadPath = read('default/modules/pathFinder/pathSquad.js');
    assert(squadPath.indexOf('breachAllowed') !== -1 && squadPath.indexOf('mayBreachTile') !== -1, 'a squad step does not hold on a spawn rampart');
    const spawn = read('default/modules/spawning/spawnGlobal.js');
    assert(spawn.indexOf('closeTowerDump') !== -1 && spawn.indexOf('poke: 1') !== -1, 'wave count stays on the close dump and the cheap wave is marked');
}

testWorkTileSizing();
testTierGate();
testSafeHoldAndPoke();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('quad phase 4 ok');
