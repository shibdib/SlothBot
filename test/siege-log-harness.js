/*
 * Siege flight recorder: body-gen reasons, per-op facts, segment 32 shape.
 * Does not need the Screeps VM.
 * Run: node test/siege-log-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const log = require(path.join(ROOT, 'default/modules/siegeLog.js'));
const monitor = require(path.join(ROOT, 'default/modules/module.monitor.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadSiegeBoosts() {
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
    };
    global.BOOST_USE = {heal: ['XLHO2', 'LHO2', 'LO'], tough: ['XGHO2', 'GHO2', 'GO']};
    global.HEAL_STOCK = 0;
    global.INTEL = {E37S12: {towers: 3}};

    const file = path.join(ROOT, 'default/modules/bodies/bodySiegeBoosts.js');
    let src = fs.readFileSync(file, 'utf8');
    src = src.replace(
        "require('termKeep')",
        '({warehouseAmount() { return global.HEAL_STOCK || 0; }})'
    );
    const mod = {exports: {}};
    vm.runInThisContext(
        '(function (exports, require, module) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, function () {
        throw new Error('unexpected require');
    }, mod);
    return mod.exports;
}

function healerGen(energy) {
    return {
        room: {name: 'E37S16'},
        energyAmount: energy,
        creepInfo: {destination: 'E37S12', operation: 'roomDenial'},
    };
}

function testHealReasons() {
    const api = loadSiegeBoosts();
    global.INTEL = {E37S12: {towers: 3}};
    global.HEAL_STOCK = 0;
    const empty = healerGen(10000);
    assert(api.checkForNeededHeal(empty, 1, 1, false, 0, 1) === false, '3 towers and no mineral do not build a healer');
    assert(empty._siegeFail === 'no heal boost in E37S16', 'empty staging room names itself, got ' + empty._siegeFail);

    global.INTEL = {E37S12: {towers: 1}};
    global.HEAL_STOCK = 0;
    const one = healerGen(10000);
    assert(api.checkForNeededHeal(one, 1, 1, false, 0, 1) === false, '1 tower still fails with no mineral');
    assert(one._siegeFail === 'no heal boost in E37S16', 'a fitting body with no mineral is still no heal boost, got ' + one._siegeFail);

    global.HEAL_STOCK = 100000;
    global.INTEL = {E37S12: {towers: 6}};
    const fat = healerGen(10000);
    assert(api.checkForNeededHeal(fat, 1, 1, false, 0, 1) === false, '6 towers do not fit a 50-part body');
    assert(fat._siegeFail === 'heal does not fit', 'stocked labs that cannot fit say so, got ' + fat._siegeFail);

    global.INTEL = {E37S12: {towers: 1}};
    global.HEAL_STOCK = 100000;
    const poor = healerGen(400);
    assert(api.checkForNeededHeal(poor, 1, 1, false, 0, 1) === false, '400 energy cannot buy the heal pair');
    assert(poor._siegeFail === 'not enough energy for heal in E37S16', 'short energy is its own reason, got ' + poor._siegeFail);

    const built = healerGen(10000);
    const heals = api.checkForNeededHeal(built, 1, 1, false, 0, 1);
    assert(heals > 0, 'stock, energy, and one tower still return a heal count, got ' + heals);
    assert(!built._siegeFail, 'a built body does not keep a fail reason');
    assert(built.creepInfo.neededBoosts && built.creepInfo.neededBoosts.boost === 'XLHO2', 'the top stocked tier is still pinned');

    assert(api.noHealBoostReason({name: 'E37S16'}) === '', 'stocked room is not a heal miss');
    global.HEAL_STOCK = 0;
    assert(api.noHealBoostReason({name: 'E34S17'}) === 'no heal boost in E34S17', 'the other staging room is named');
}

function testRecorder() {
    const memory = {};
    log.bindMemory(memory);
    log.reset();
    global.Game = {time: 100};

    log.noteBodyFail('E37S12', 'roomDenial', 'no heal boost in E37S16');
    log.noteBodyFail('E37S12', 'roomDenial', 'no heal boost in E37S16');
    assert(log.bodyFailCount('E37S12') === 2, 'body failures are readable for the stall abort');
    let snap = log.snapshot();
    assert(snap.E37S12.fail === 'no heal boost in E37S16', 'segment row keeps the body reason');
    assert(snap.E37S12.failN === 2, 'repeated body failures count, got ' + snap.E37S12.failN);
    assert(snap.E37S12.op === 'roomDenial', 'op type is kept');
    assert(!snap.E37S12.formed && !snap.E37S12.launch, 'a body miss has not formed or launched');
    assert(memory._slog.E37S12.fail === 'no heal boost in E37S16', 'the first new reason is saved for a reset');

    log.noteIdle('E37S12', 'roomDenial', 'forming');
    log.noteIdle('E37S12', 'roomDenial', 'renew');
    snap = log.snapshot();
    assert(snap.E37S12.idle.forming === 1, 'one idle reason per tick');
    assert(!snap.E37S12.idle.renew, 'the second reason in the same tick is dropped');

    global.Game.time = 101;
    log.noteIdle('E37S12', 'roomDenial', 'renew');
    global.Game.time = 102;
    log.noteIdle('E37S12', 'roomDenial', 'forming');
    snap = log.snapshot();
    assert(snap.E37S12.idle.forming === 2 && snap.E37S12.idle.renew === 1, 'idle reasons add up across ticks, got ' + JSON.stringify(snap.E37S12.idle));

    log.noteFormed('E37S12', 'roomDenial', 200, 'h1t3m0');
    log.noteLaunch('E37S12', 'roomDenial', 250);
    log.noteLaunch('E37S12', 'roomDenial', 900);
    log.noteArrival('E37S12', 'roomDenial', 1100, 'h1t3m0r3');
    log.noteArrival('E37S12', 'roomDenial', 50, 'h0');
    snap = log.snapshot();
    assert(snap.E37S12.formed === 1 && snap.E37S12.formedT === 200, 'a commit counts as one wave');
    assert(snap.E37S12.launch === 250, 'launch tick stays the first departure, got ' + snap.E37S12.launch);
    assert(snap.E37S12.ttl === 1100 && snap.E37S12.arrive === 102, 'arrival TTL is the first entry');
    assert(snap.E37S12.boost === 'h1t3m0r3', 'arrival boosts replace the form-up code, got ' + snap.E37S12.boost);

    log.noteWork('E54S14', 'stronghold', 960, 0);
    snap = log.snapshot();
    assert(snap.E54S14.hps === 960 && snap.E54S14.inc === 0, 'a cold work tile still reports incoming, got ' + JSON.stringify(snap.E54S14));
    log.noteWork('E54S14', 'stronghold', 960, 150);
    log.noteDamage('E54S14', 'stronghold', 40);
    log.noteDamage('E54S14', 'stronghold', 999);
    global.Game.time = 103;
    log.noteDamage('E54S14', 'stronghold', 10);
    log.noteIdle('E54S14', 'stronghold', 'cannotTank');
    snap = log.snapshot();
    assert(snap.E54S14.hps === 960 && snap.E54S14.inc === 150, 'work tile keeps heal and incoming');
    assert(snap.E54S14.dmg === 50, 'damage adds once per tick, got ' + snap.E54S14.dmg);
    assert(snap.E54S14.idle.cannotTank === 1, 'cannot-tank idle is its own reason');

    log.remember('lsq8413', 'E54S14', 4, 43);
    log.noteDeath('lsq8413', {operation: 'stronghold', destination: 'E54S14'});
    log.noteDeath('lsq1', {operation: 'roomDenial', destination: 'E37S12', lastPos: {roomName: 'E37S12', x: 1, y: 2}});
    log.noteDeath('lsq2', {operation: 'roomDenial', destination: 'E37S12', lastPos: {roomName: 'E37S12', x: 3, y: 4}});
    log.noteDeath('lsq3', {operation: 'roomDenial', destination: 'E37S12', lastPos: {roomName: 'E37S12', x: 5, y: 6}});
    log.noteDeath('lsq4', {operation: 'roomDenial', destination: 'E37S12', lastPos: {roomName: 'E37S12', x: 7, y: 8}});
    log.noteDeath('lsq5', {operation: 'roomDenial', destination: 'E37S12', lastPos: {roomName: 'E37S12', x: 9, y: 10}});
    log.noteDeath('hauler', {operation: 'haul', destination: 'E37S12', lastPos: {roomName: 'E1N1', x: 1, y: 1}});
    snap = log.snapshot();
    assert(snap.E54S14.dead[0] === 'E54S14:4,43', 'death uses the last heap position, got ' + JSON.stringify(snap.E54S14.dead));
    assert(snap.E37S12.dead.length === 4 && snap.E37S12.dead[3] === 'E37S12:9,10', 'only the latest four positions are kept, got ' + JSON.stringify(snap.E37S12.dead));
    assert(snap.E37S12.deadN === 5, 'deaths still count after the list is capped, got ' + snap.E37S12.deadN);
    assert(!snap.E37S12.dead.some(p => p.indexOf('E1N1') >= 0), 'a hauler death is not a siege death');

    const code = log.boostCode([[
        {type: 'tough', boost: 'XGHO2'},
        {type: 'ranged_attack', boost: 'XKHO2'},
        {type: 'move'},
        {type: 'heal', boost: 'LO'},
    ], [
        {type: 'heal', boost: 'XLHO2'},
        {type: 'move', boost: 'XZHO2'},
    ]]);
    assert(code === 'h1t3m0r3', 'boost code is the weakest tier on the wave, got ' + code);
    assert(log.sumDamage([
        {event: 1, objectId: 'me', data: {damage: 12}},
        {event: 1, objectId: 'them', data: {damage: 99}},
        {event: 2, objectId: 'me', data: {damage: 5}},
    ], {me: 1}) === 12, 'only our attack events count');

    log.noteAbort('E37S12', 'roomDenial', 'stall');
    snap = log.snapshot();
    assert(snap.E37S12.abort === 'stall', 'segment 32 records the abort reason');
    log.noteAbort('E37S12', 'roomDenial', 'stall');
    assert(log.snapshot().E37S12.abort === 'stall', 'a repeated abort does not change the reason');

    log.persist();
    log.reset();
    snap = log.snapshot();
    assert(snap.E37S12.fail === 'no heal boost in E37S16', 'a reset reloads the saved reason');
    assert(snap.E37S12.failN === 2, 'the saved failure count comes back, got ' + snap.E37S12.failN);
    assert(snap.E54S14.idle.cannotTank === 1, 'idle flushed by persist survives a reset');
}

function testSegment() {
    const summary = monitor.buildSummary({
        time: 8083440,
        bucket: 9000,
        cpuAvg: 20,
        cpuLimit: 292,
        errors: 0,
        rooms: [],
        remotes: [],
        siege: {
            E37S12: {
                op: 'roomDenial',
                fail: 'no heal boost in E37S16',
                failN: 14,
                idle: {forming: 1200, renew: 400},
            },
            E38S13: {
                op: 'roomDenial',
                fail: 'no heal boost in E34S17',
                failN: 9,
                idle: {moveBlocked: 800},
            },
        },
    });
    assert(summary.v === 'm32', 'monitor version stays m32');
    assert(summary.sg.E37S12.fail === 'no heal boost in E37S16', 'E37S12 fail is on segment 32');
    assert(summary.sg.E38S13.fail === 'no heal boost in E34S17', 'E38S13 fail is on segment 32');
    const parsed = JSON.parse(monitor.fit(summary));
    assert(parsed.sg.E37S12.idle.forming === 1200, 'a small siege log is not trimmed');

    const empty = monitor.buildSummary({time: 1, bucket: 1, cpuAvg: 1, cpuLimit: 20, errors: 0, rooms: [], siege: null});
    assert(!empty.sg, 'no siege rows means no sg key');

    const dead = [];
    for (let i = 0; i < 500; i++) dead.push('E54S14:4,43');
    const siege = {};
    for (let i = 0; i < 8; i++) {
        siege['E3' + i + 'S12'] = {
            op: 'roomDenial',
            fail: 'no heal boost in E37S16',
            failN: 4,
            idle: {forming: 1000},
            dead: dead.slice(),
        };
    }
    const fat = monitor.buildSummary({
        time: 1, bucket: 1, cpuAvg: 1, cpuLimit: 20, errors: 0, rooms: [], siege: siege,
    });
    const fatJson = monitor.fit(fat);
    assert(fatJson.length <= 9000, 'trimmed segment stays under 9KB, got ' + fatJson.length);
    const fatParsed = JSON.parse(fatJson);
    assert(fatParsed.sg.E30S12.fail === 'no heal boost in E37S16', 'trimming drops positions before the reason');
    assert(!fatParsed.sg.E30S12.dead, 'death positions are the first thing trimmed');
    assert(fatParsed.sg.E30S12.idle.forming === 1000, 'idle stays when dropping deaths is enough');
}

testHealReasons();
testRecorder();
testSegment();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege log ok');
