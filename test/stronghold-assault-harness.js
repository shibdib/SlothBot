/*
 * L4 / L5 stronghold intel, tactic scores, and the auto-open gates.
 * Does not need the Screeps VM.
 * Run: node test/stronghold-assault-harness.js
 *
 * A scenario room is exampleRoom(kind, level). observe() stamps the layout
 * and the tower map. select() returns the tactic, the score, and why it
 * opened or skipped. commit() writes that onto an op object.
 */

'use strict';

const path = require('path');
const Module = require('module');
const reservePath = path.join(__dirname, '../default/modules/siegeReserve.js');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'siegeReserve') return origRequire.call(this, reservePath);
    return origRequire.apply(this, arguments);
};
const assault = require(path.join(__dirname, '../default/modules/strongholdAssault.js'));
const reserve = require(reservePath);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function plan(kind, level, extra) {
    const room = assault.exampleRoom(kind, level);
    const view = assault.observe(room);
    const input = {
        level: view.level,
        sig: view.sig,
        layout: view.layout,
        core: view.core,
        towers: view.towers,
        rampart: view.rampart,
        defenders: view.defenders,
        snipe: view.snipe,
        choke: view.choke,
        face: view.face,
        map: view.map,
        boosts: assault.fullT3(),
        flags: {l4: true, l5: true},
        loot: 500000,
        remoteValue: 0,
        collapse: 20000,
        travel: 200,
        manual: false,
    };
    const over = extra || {};
    for (const key in over) input[key] = over[key];
    return {view: view, pick: assault.select(input)};
}

function testFalloff() {
    assert(assault.shotPower(1) === 600, 'a tower in optimal range hits for 600, got ' + assault.shotPower(1));
    assert(assault.shotPower(5) === 600, 'optimal range is still 600, got ' + assault.shotPower(5));
    assert(assault.shotPower(10) === 450, 'mid falloff is 450, got ' + assault.shotPower(10));
    assert(assault.shotPower(20) === 150, 'past the falloff range is 150, got ' + assault.shotPower(20));
    assert(assault.shotPower(30) === 150, 'a far tile stays at the minimum, got ' + assault.shotPower(30));

    const map = assault.buildMap([
        {x: 10, y: 10, energy: 1000},
        {x: 12, y: 10, energy: 1000},
    ]);
    const both = assault.readDamage(map, 11, 10);
    assert(both.dmg === 1200 && both.reach === 2, 'two adjacent towers add, got ' + both.dmg + ' reach ' + both.reach);
    const far = assault.readDamage(map, 40, 40);
    assert(far.dmg === 300 && far.reach === 0, 'outside the falloff radius both towers still shoot the minimum and do not count as reaching, got ' + far.dmg + '/' + far.reach);

    const bumped = assault.readDamage(map, 11, 10, function (ctx) {
        return ctx.falloff + 50;
    });
    assert(bumped.dmg === 1250 && bumped.reach === 2, 'predict replaces the falloff sum and keeps the reach, got ' + bumped.dmg);
    const thrown = assault.readDamage(map, 11, 10, function () {
        throw new Error('model down');
    });
    assert(thrown.dmg === 1200, 'a predict throw keeps the tower sum, got ' + thrown.dmg);

    assault.remember('E36S14', [{x: 10, y: 10, energy: 1000}]);
    assert(assault.roomDamage('E36S14', 10, 10) === 600, 'the heap map answers a tile without rebuilding');
    assault.forget('E36S14');
    assert(assault.roomDamage('E36S14', 10, 10) === 0, 'forget drops the heap map');
}

function testLayouts() {
    const packed = plan('packed', 4);
    assert(packed.view.layout === 'packed', 'a tight tower box is packed, got ' + packed.view.layout);
    assert(packed.view.defenders.length === 1 && packed.view.defenders[0].ta === 2, 'defender attack boost tier is kept');
    assert(packed.pick.tactic === 'quad' && packed.pick.open, 'L4 packed default is a quad, got ' + JSON.stringify({
        tactic: packed.pick.tactic, open: packed.pick.open, reason: packed.pick.reason, why: packed.pick.why, scores: packed.pick.scores,
    }));
    assert(packed.pick.squads.length === 1 && packed.pick.squads[0].waitFor === 4, 'the quad is one 4-creep wing');

    const exposed = plan('exposed', 4);
    assert(exposed.view.layout === 'exposed', 'an outlier tower is exposed, got ' + exposed.view.layout);
    assert(exposed.view.snipe && exposed.view.snipe.reach <= 2, 'the outlier has an approach few towers reach');
    assert(exposed.pick.tactic === 'snipe' && exposed.pick.open, 'the exposed tower is sniped, got ' + JSON.stringify({
        tactic: exposed.pick.tactic, reason: exposed.pick.reason, scores: exposed.pick.scores, why: exposed.pick.why,
    }));
    assert(exposed.pick.aim && exposed.pick.aim.x === 44, 'snipe aims the outlier tower, got ' + JSON.stringify(exposed.pick.aim));
    assert(exposed.pick.squads[0].waitFor === 2 && exposed.pick.squads[0].loadout === 'ranged', 'snipe is a ranged duo');

    const hall = plan('corridor', 4);
    assert(hall.view.layout === 'corridor', 'a one-wide hall is a corridor, got ' + hall.view.layout);
    assert(hall.view.choke && hall.view.choke.width === 1, 'the hall choke is one tile');
    assert(!hall.view.face, 'a one-wide hall has no 2×2 on the core');
    assert(hall.pick.tactic === 'snake' && hall.pick.open, 'the hall is a snake, got ' + JSON.stringify({
        tactic: hall.pick.tactic, reason: hall.pick.reason, why: hall.pick.why, scores: hall.pick.scores,
    }));
    assert(hall.pick.squads.length === 2 && hall.pick.squads[1].snake === 1, 'the snake is two dismantle pairs, the second following the first');

    const fort = plan('fort', 5);
    assert(fort.pick.tactic === 'mega' && fort.pick.open, 'L5 pairs two squads, got ' + JSON.stringify({
        tactic: fort.pick.tactic, reason: fort.pick.reason, why: fort.pick.why, scores: fort.pick.scores,
        face: fort.view.face && fort.view.face.dmg,
    }));
    assert(fort.pick.squads.length === 2, 'mega fields two wings, got ' + fort.pick.squads.length);
    assert(fort.pick.reserve && fort.pick.reserve.need.XLHO2 > 2000, 'mega reserves more than one quad of heal, got ' + JSON.stringify(fort.pick.reserve && fort.pick.reserve.need));

    const rotated = assault.layoutSig({x: 10, y: 10}, [{x: 12, y: 10}, {x: 10, y: 12}]);
    const turned = assault.layoutSig({x: 20, y: 20}, [{x: 20, y: 18}, {x: 18, y: 20}]);
    assert(rotated && rotated === turned, 'a rotated tower pair keeps the same signature, got ' + rotated + ' vs ' + turned);
}

function testGates() {
    const off = plan('packed', 4, {flags: {}});
    assert(off.pick.open === false && off.pick.reason === 'flag' && off.pick.tactic === 'quad', 'auto stays off without the flag, and the quad is still the recorded choice, got ' + off.pick.reason + '/' + off.pick.tactic);

    assert(assault.ownsAuto({invaderCoreLevel: 4}, {}) === false, 'L4 auto is off by default');
    assert(assault.ownsAuto({invaderCoreLevel: 5}, {strongholdL4: true}) === false, 'the L4 flag does not open L5');
    assert(assault.ownsAuto({invaderCoreLevel: 4}, {strongholdL4: true}) === true, 'strongholdL4 opens L4');
    assert(assault.ownsAuto({invaderCoreLevel: 5}, {strongholdL5: 1}) === true, 'strongholdL5 opens L5');
    assert(assault.ownsAuto({invaderCoreLevel: 3}, {strongholdL4: true, strongholdL5: true}) === false, 'L3 stays on the old opener');

    const early = plan('packed', 4, {collapse: 400, travel: 200});
    assert(early.pick.open === false && early.pick.reason === 'collapse', 'a core that dies before travel + kill + loot is skipped, got ' + early.pick.reason);

    const poor = plan('packed', 4, {loot: 1, remoteValue: 0});
    assert(poor.pick.open === false && poor.pick.reason === 'loot', 'loot under the wave cost is skipped, got ' + poor.pick.reason + ' cost ' + poor.pick.cost);

    const blocked = plan('packed', 4, {boosts: {}});
    assert(blocked.pick.open === false && blocked.pick.reason === 'boosts', 'an empty boost bank does not commit, got ' + blocked.pick.reason);

    const manual = plan('packed', 4, {flags: {}, manual: true, loot: 1, boosts: {}, collapse: 10});
    assert(manual.pick.open === true && manual.pick.tactic === 'quad', 'a manual target still picks the quad with the flags off, got ' + manual.pick.reason + '/' + manual.pick.tactic);

    const hotRoom = assault.exampleRoom('packed', 4);
    hotRoom.predict = function (ctx) { return ctx.falloff + 50000; };
    const hotView = assault.observe(hotRoom);
    const hotPick = assault.select({
        level: 4,
        face: hotView.face,
        snipe: hotView.snipe,
        choke: hotView.choke,
        rampart: hotView.rampart,
        boosts: assault.fullT3(),
        flags: {l4: true},
        loot: 500000,
        collapse: 20000,
        travel: 200,
        layout: hotView.layout,
        sig: hotView.sig,
    });
    assert(hotPick.open === false && hotPick.reason === 'heal', 'predict can raise tower damage until nothing tanks, got ' + hotPick.reason + ' face ' + (hotView.face && hotView.face.dmg));

    const seen = plan('packed', 4);
    const raised = assault.consider('E36S14', {
        view: seen.view,
        predict: function (ctx) { return ctx.falloff + 50000; },
        boosts: assault.fullT3(),
        flags: {l4: true},
        loot: 500000,
        collapse: 20000,
        travel: 200,
        remoteValue: 0,
    });
    assert(raised.open === false && raised.reason === 'heal', 'consider lets a later damage model replace the falloff on the chosen tiles, got ' + raised.reason);
}

function testCommitAndReserve() {
    const packed = plan('packed', 4);
    const op = {type: 'stronghold', tick: 1, waveLimit: 8};
    assault.commit(op, packed.pick, 'E36S14');
    assert(op.tactic === 'quad' && op.tacticLog.tactic === 'quad' && op.tacticLog.outcome === 'planned', 'commit logs the tactic on the op, got ' + JSON.stringify(op.tacticLog));
    assert(op.outcome === 'planned' && op.waveLimit === 4, 'a quad caps the wave at 4, got ' + op.waveLimit);
    assert(op.squads && op.squads[0].waitFor === 4, 'the squad plan is on the op');

    const stocks = {XLHO2: 3000, XGHO2: 2000, XKHO2: 1000, XZH2O: 1000, XZHO2: 3000};
    const custom = {XLHO2: 4000, XGHO2: 2000, XKHO2: 1000, XZH2O: 1000, XZHO2: 3000};
    const held = reserve.decide({
        dest: 'E36S14',
        loadout: 'ranged',
        waitFor: 4,
        now: 50,
        hold: null,
        rooms: [{name: 'E35S14', launch: 1, dist: 1}],
        stocksOf: function () { return stocks; },
        need: custom,
    });
    assert(held.queue === false && held.reason === 'pull' && held.hold.need.XLHO2 === 4000, 'a paired wave keeps its summed heal need, got ' + JSON.stringify(held));

    global.INTEL = {E36S14: {name: 'E36S14'}};
    global.Memory = {targetRooms: {E36S14: op}};
    global.Game = {time: 80};
    assault.noteOutcome('E36S14', 'cleared');
    assert(op.outcome === 'cleared' && op.tacticLog.outcome === 'cleared', 'the outcome lands on the op');
    assert(global.INTEL.E36S14.shOut.outcome === 'cleared' && global.INTEL.E36S14.shOut.tactic === 'quad', 'the outcome stays on intel after the op is dropped');
    delete global.INTEL;
    delete global.Memory;
    delete global.Game;
}

function main() {
    testFalloff();
    testLayouts();
    testGates();
    testCommitAndReserve();
    if (failed) {
        console.error(failed + ' failed');
        process.exit(1);
    }
    console.log('stronghold assault harness ok');
}

main();
