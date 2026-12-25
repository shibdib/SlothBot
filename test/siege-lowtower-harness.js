/*
 * Siege stage 2 (SB-64): low-tower unboosted quad, behind a flag that
 * defaults OFF. No Screeps VM.
 * Run: node -r ./test/screeps-resolve.js test/siege-lowtower-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const abs = (rel) => path.join(ROOT, rel);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// --- stubs for modules the code under test requires by bare name ---
// Changing a modeled input drops siegeLowTower's per-room cover cache, the
// same way a new tower count or a new tick window would on live.
const bodyRaw = {damage: 600, parts: 20};
const body = {};
for (const k of ['damage', 'parts']) {
    Object.defineProperty(body, k, {
        get: () => bodyRaw[k],
        set: (v) => { bodyRaw[k] = v; if (global.__ltReset) global.__ltReset(); },
    });
}
const picker = {winnable: true};
const STUBS = {
    bodySiegeBoosts: {
        getSiegeTowerDamage: () => body.damage,
        getMaxSiegeHealParts: () => body.parts,
    },
    siegePick: {roomWinnable: () => picker.winnable},
};
const MAP = {
    siegeLowTower: abs('default/modules/siegeLowTower.js'),
    siegePause: abs('default/modules/siegePause.js'),
    hcUtils: abs('default/modules/highCommand/hcUtils.js'),
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
    if (Object.prototype.hasOwnProperty.call(MAP, id)) return origRequire.call(this, MAP[id]);
    return origRequire.apply(this, arguments);
};

// --- globals ---
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.TOUGH = 'tough';
global.HEAL = 'heal';
global.MOVE = 'move';
global.HEAL_POWER = 12;
global.FIND_HOSTILE_SPAWNS = 'hostileSpawns';
global.ATTACK_COOLDOWN = 3000;
global.MY_USERNAME = 'Bob';
global.MY_ROOMS = ['W0N1'];
global.log = {a() {}, d() {}};
global.roomLink = (r) => r;

function reset() {
    delete global.SIEGE_LOWTOWER_ENABLED;
    delete global.SIEGE_LOWTOWER_CAP;
    delete global.SIEGE_ENABLED;
    global.MAX_LEVEL = 8;
    global.FRIENDLIES = ['Ally'];
    global.NO_DIRECT_ATTACKS = [];
    global.Game = {time: 50000, rooms: {}};
    global.Memory = {targetRooms: {}};
    global.INTEL = {};
    body.damage = 600;
    body.parts = 20;
    picker.winnable = true;
}

function mkIntel(towers, extra) {
    return Object.assign({name: 'W0N4', owner: 'Enemy', towers: towers, level: 8, safemode: 0, lastObservation: 49990}, extra || {});
}

const lt = require(MAP.siegeLowTower);
global.__ltReset = lt._resetCacheForTest;
const utils = require(MAP.hcUtils);
const gate = require(abs('default/modules/offensiveGate.js'));

function read(rel) {
    return fs.readFileSync(abs(rel), 'utf8');
}

function testFlagOff() {
    reset();
    assert(lt.LOWTOWER_ENABLED === false, 'LOWTOWER_ENABLED constant is false');
    assert(lt.enabled() === false, 'the flag defaults off');
    assert(lt.eligible(mkIntel(1)) === false, 'flag off: a one-tower room is not eligible');
    assert(lt.eligible(mkIntel(0)) === false, 'flag off: a towerless room is not eligible');
    assert(lt.applies({type: 'roomDenial'}, mkIntel(1)) === false, 'flag off: applies is false');
    assert(utils.roomDenialLaunchOk(mkIntel(1)) === false, 'flag off: roomDenialLaunchOk stays false under the pause');
    assert(utils.roomDenialLaunchOk(mkIntel(0)) === false, 'flag off: a towerless room is not a siege launch');
    assert(utils.isSiegeCounted({type: 'roomDenial', lowTower: 1}) === true, 'flag off: a stamped op still counts as a siege');
    assert(utils.isSiegeCounted({type: 'roomDenial'}) === true, 'flag off: a plain roomDenial counts');
    assert(utils.isSiegeCounted({type: 'remoteDenial', nukeLaunched: true, dDay: 5}) === true, 'a nuke follow-up still holds a siege slot');
    assert(utils.isSiegeCounted({type: 'guard'}) === false, 'a guard is not a siege');
    Memory.targetRooms.W0N4 = {type: 'roomDenial', manual: true};
    INTEL.W0N4 = mkIntel(1);
    assert(lt.sweep(Game.time).length === 0, 'flag off: sweep reports nothing');
    assert(Memory.targetRooms.W0N4.lowTower === undefined, 'flag off: sweep stamps nothing');
    assert(lt.stamp(Memory.targetRooms.W0N4, INTEL.W0N4, 'W0N4') === false, 'flag off: stamp refuses');
}

function testEligibility() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    assert(lt.enabled() === true, 'the global turns the flag on');
    assert(lt.eligible(mkIntel(1)) === true, 'one tower, dump 600: eligible');
    assert(lt.eligible(mkIntel(0)) === true, 'zero towers: eligible');
    body.damage = 864;
    assert(lt.unboostedCovers(mkIntel(1), 'W0N4') === true, 'a dump equal to the 864 pool is covered');
    body.damage = 900;
    assert(lt.eligible(mkIntel(1)) === false, 'dump 900 is over the 864 pool: not eligible');
    body.damage = 600;
    assert(lt.eligible(mkIntel(2)) === false, 'two towers: not eligible');
    assert(lt.eligible(mkIntel(1, {owner: 'Ally'})) === false, 'a friendly owner is not eligible');
    assert(lt.eligible(mkIntel(1, {owner: undefined})) === false, 'an unowned room is not eligible');
    global.MAX_LEVEL = 5;
    assert(lt.eligible(mkIntel(1)) === false, 'MAX_LEVEL under 6 is not eligible');
    global.MAX_LEVEL = 8;
    body.damage = 900;
    body.parts = 30;
    assert(lt.unboostedCovers(mkIntel(1), 'W0N4') === true, 'the heal-part count from the model feeds the pool (1296)');
    body.parts = 0;
    assert(lt.unboostedCovers(mkIntel(1), 'W0N4') === false, 'a zero heal-part answer falls back to 20 (864 < 900)');
    body.parts = 20;

    body.damage = null;
    assert(lt.eligible(mkIntel(1)) === false, 'null damage with one tower fails closed');
    assert(lt.eligible(mkIntel(0)) === true, 'null damage with no towers counts as covered');
    body.damage = 0;
    assert(lt.eligible(mkIntel(1)) === false, 'zero damage with one tower fails closed');
    assert(lt.eligible(mkIntel(0)) === true, 'zero damage with no towers counts as covered');
    assert(lt.unboostedCovers(null, 'W0N4') === false, 'missing intel is not covered');
}

function testSeededAndSweep() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const op = {type: 'roomDenial', manual: true, waveLimit: 8};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(1);
    assert(lt.applies(op, INTEL.W0N4, 'W0N4') === true, 'a seeded manual op with one tower applies without a stamp');
    assert(op.lowTower === undefined, 'applies does not write the stamp');
    const out = lt.sweep(Game.time);
    assert(out.length === 0, 'sweep of a healthy seeded op aborts nothing');
    assert(op.lowTower === 1 && op.boostTier === 'none', 'sweep stamps a seeded op unboosted');
    assert(op.boosts === undefined && op.optionalBoosts === undefined, 'the stamp clears boost lists');
    assert(op.waveLimit === 8, 'a manual op keeps its wave limit');

    const auto = {type: 'roomDenial', waveLimit: 12};
    lt.stamp(auto, INTEL.W0N4, 'W0N4');
    assert(auto.lowTower === 1 && auto.waveLimit === lt.LOWTOWER_WAVE_LIMIT && auto.waveLimit === 4, 'an auto op gets the 4-wave limit');

    const other = {type: 'roomDenial'};
    assert(lt.stamp(other, mkIntel(3), 'W0N4') === false && other.lowTower === undefined, 'stamp does not apply to a three-tower room');
    const stale = {type: 'roomDenial', lowTower: 1};
    assert(lt.stamp(stale, mkIntel(3), 'W0N4') === true && stale.lowTower === 1,
        'stamp keeps a stamped op even if intel no longer applies');
}

function testAbort() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const op = {type: 'roomDenial', manual: true, lowTower: 1};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(2);
    let out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].key === 'W0N4' && out[0].why === 'towers',
        'an uncommitted stamped op that grew to two towers aborts as towers, got ' + JSON.stringify(out));
    assert(lt.abortReason(op, mkIntel(2), Game.time) === 'towers', 'uncommitted abortReason is towers over one tower');

    INTEL.W0N4 = mkIntel(1);
    body.damage = 900;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === 'cover', 'uncommitted cover fail after stamp aborts');
    body.damage = 600;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === '', 'a healthy stamped op does not abort');

    const committed = {type: 'roomDenial', lowTower: 1, committed: 1};
    const waved = {type: 'roomDenial', lowTower: 1, waves: 1};
    const inTransit = {type: 'roomDenial', lowTower: 1, launchTick: Game.time - 10};
    assert(lt.abortReason(waved, mkIntel(2), Game.time) === '', 'waves>0 is committed: tower growth waits one sweep');
    assert(lt.abortReason(waved, mkIntel(2), Game.time) === 'towers', 'waves>0 aborts on the second sweep');
    assert(lt.abortReason(committed, mkIntel(2), Game.time) === '', 'committed tower growth waits one sweep');
    assert(lt.abortReason(committed, mkIntel(2), Game.time) === 'towers', 'committed tower growth aborts on the second sweep');
    assert(lt.abortReason(inTransit, mkIntel(2), Game.time) === '', 'a wave in transit (launchTick) waits one sweep');
    assert(lt.abortReason(inTransit, mkIntel(2), Game.time) === 'towers', 'a wave in transit aborts on the second sweep');
    const coverOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 900;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'committed cover fail waits one sweep');
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === 'cover', 'committed cover fail aborts on the second sweep');
    body.damage = 600;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'healthy re-read after a cover abort does not re-abort; strike clears only after a second clean read');
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'second clean live read clears the cover strike');

    const okOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === '', 'committed covered dump does not abort');
    body.damage = 900;
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === '', 'first hot re-read after a covered commit waits one sweep (no permanent latch)');
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === 'cover', 'genuine sustained cover fail aborts on the second sweep');
    body.damage = 600;

    const strikeOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(strikeOp, mkIntel(2), Game.time) === '', 'first tower strike waits');
    assert(lt.abortReason(strikeOp, mkIntel(1), Game.time) === '', 'one clean read does not clear the strike');
    assert(lt.abortReason(strikeOp, mkIntel(1), Game.time) === '', 'two clean reads clear the strike');
    assert(lt.abortReason(strikeOp, mkIntel(2), Game.time) === '', 'after clear, tower growth waits one sweep again');

    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'abort:cover', 'handoff falls back to abort when no higher-tier op exists');
    assert(lt.handoff({type: 'roomDenial', lowTower: 1, higherTier: 'boostedQuad'}, INTEL.W0N4, 'cover') === 'escalate:boostedQuad', 'handoff escalates to a higher-tier op when one exists');
    assert(lt.handoff(committed, INTEL.W0N4, '') === '', 'handoff with no reason is empty');
    op.waves = 3;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === '', 'three waves is still allowed');
    op.waves = 4;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === 'waves', 'four waves aborts');
    out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].why === 'waves', 'sweep reports the wave abort');
    assert(lt.abortReason({type: 'guard'}, INTEL.W0N4, Game.time) === '', 'a non-roomDenial never aborts here');
    delete global.SIEGE_LOWTOWER_ENABLED;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === '', 'flag off: no low-tower abort');

    const intel = {};
    const first = gate.applyDenialBackoff(intel, 10000, 0, 4);
    assert(first.delay === 1500 && first.until === 11500, 'the first abort backs off 1500');
    const second = gate.applyDenialBackoff(intel, 20000, 0, 4);
    assert(second.delay === 3000 && second.until === 23000, 'a repeat abort doubles the backoff to 3000');
}

function testCap() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    Memory.targetRooms.W0N4 = {type: 'roomDenial', lowTower: 1};
    Memory.targetRooms.W0N9 = {type: 'guard', lowTower: 1};
    assert(lt.LOWTOWER_CAP === 1 && lt.cap() === 1, 'the cap is one');
    assert(lt.count('W0N5') === 1, 'only stamped roomDenials count');
    assert(lt.capOk('W0N5') === false, 'a second eligible room is refused');
    assert(lt.capOk('W0N4') === true, 'the op that holds the slot is not refused by itself');
    global.SIEGE_LOWTOWER_CAP = 2;
    assert(lt.capOk('W0N5') === true, 'the cap can be raised from the console');
    assert(utils.isSiegeCounted(Memory.targetRooms.W0N4) === false, 'a stamped op is outside SIEGE_LIMIT, so a limit of 0 cannot trim it');
}

function testLaunchGate() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    assert(utils.roomDenialLaunchOk(mkIntel(1)) === true, 'flag on: a one-tower room passes the launch gate under the pause');
    assert(utils.roomDenialLaunchOk(mkIntel(0)) === true, 'flag on: an eligible towerless room passes');
    assert(utils.roomDenialLaunchOk(mkIntel(2)) === false, 'flag on: two towers stay paused');
    assert(utils.roomDenialLaunchOk(mkIntel(1, {owner: 'Ally'})) === false, 'a friendly is never a launch');
    assert(utils.roomDenialLaunchOk(mkIntel(1, {safemode: Game.time + 100})) === false, 'safe mode still blocks the launch');
    assert(utils.roomDenialLaunchOk(mkIntel(1, {denialUntil: Game.time + 100})) === false, 'a backoff still blocks the launch');
    assert(utils.isSiegeCounted({type: 'roomDenial', lowTower: 1}) === false, 'flag on: a stamped op is not a counted siege');
    assert(utils.isSiegeCounted({type: 'roomDenial'}) === true, 'flag on: a plain roomDenial still counts');
}

function testPauseLoopAndConversion() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    INTEL.W0N4 = mkIntel(1);
    INTEL.W0N5 = mkIntel(2, {name: 'W0N5'});
    assert(lt.applies({type: 'roomDenial', lowTower: 1}, INTEL.W0N4, 'W0N4') === true, 'the pause loop spares an applying op');
    assert(lt.applies({type: 'roomDenial'}, INTEL.W0N5, 'W0N5') === false, 'the pause loop still deletes a two-tower roomDenial');

    const op = {type: 'roomDenial'};
    const spawnRoom = {name: 'W0N4', hostileCreeps: [], find: (t) => (t === FIND_HOSTILE_SPAWNS ? [{}] : [])};
    INTEL.W0N4 = mkIntel(0);
    assert(lt.holdsAsDenial(op, spawnRoom) === true, '0 towers plus a hostile spawn stays roomDenial');
    const bare = {name: 'W0N4', hostileCreeps: [], find: () => []};
    assert(lt.holdsAsDenial(op, bare) === false, '0 towers, no spawn, no armed creep converts to guard');
    const armed = {name: 'W0N4', hostileCreeps: [{hasActiveBodyparts: (p) => p === 'ranged_attack'}], find: () => []};
    assert(lt.holdsAsDenial(op, armed) === true, '0 towers plus an armed creep stays roomDenial');
    const idle = {name: 'W0N4', hostileCreeps: [{hasActiveBodyparts: () => false}], find: () => []};
    assert(lt.holdsAsDenial(op, idle) === false, 'an unarmed creep does not hold the op');
    assert(lt.holdsAsDenial({type: 'guard'}, spawnRoom) === false, 'a non-roomDenial op is not held');
    INTEL.W0N4 = mkIntel(2);
    assert(lt.holdsAsDenial(op, spawnRoom) === false, 'a non-lowTower op (two towers) still converts');
    delete global.SIEGE_LOWTOWER_ENABLED;
    INTEL.W0N4 = mkIntel(0);
    assert(lt.holdsAsDenial(op, spawnRoom) === false, 'flag off: conversion is unchanged');
}

function testSiegeAffordable() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    global.HEAL = 'heal';
    Memory.empireCenter = {x: -1, y: -1, room: 'W0N1', tick: 1, weight: 1, key: 'W0N1'};
    const boost = require(abs('default/modules/highCommand/hcSiegeBoost.js'));
    const intel = mkIntel(1);
    Memory._campaign = {user: 'Enemy'};
    assert(boost.siegeAffordable(intel) === true, 'an eligible room passes with no boost stock at all');
    picker.winnable = false;
    assert(boost.siegeAffordable(intel) === false, 'it still fails when the squad cannot win');
    picker.winnable = true;
    delete Memory._campaign;
    assert(boost.siegeAffordable(intel) === false, 'it still fails in peace with no active enemy');
}

function loadTargets() {
    const file = abs('default/modules/highCommand/hcTargets.js');
    const stubs = {
        hcUtils: {getPriority: () => 1, scoreOriginDistance: () => 3, siegeOpLevel: () => 2, isSiegeCounted: () => false},
        hcCombatAdapt: {decayLevel: (level, at) => ({level: level, at: at})},
        'module.notifications': {notifySiegeLaunch() {}, notifySiegeEvent() {}},
        bodySiegeBoosts: {SIEGE_REQUIRED_BOOSTS: [], SIEGE_OPTIONAL_BOOSTS: []},
        siegePause: require(MAP.siegePause),
        siegeLowTower: lt,
    };
    const mod = {exports: {}};
    vm.runInThisContext('(function (exports, require, module) {\n' + fs.readFileSync(file, 'utf8') + '\n})', {filename: file})(
        mod.exports, (n) => { if (!(n in stubs)) throw new Error('unstubbed ' + n); return stubs[n]; }, mod);
    return mod.exports;
}

function testTargets() {
    reset();
    const targets = loadTargets();
    INTEL.W0N4 = mkIntel(1);
    targets.setTarget('W0N4', 'roomDenial', 2);
    assert(!Memory.targetRooms.W0N4, 'flag off: setTarget stays paused for a one-tower room');

    global.SIEGE_LOWTOWER_ENABLED = true;
    targets.setTarget('W0N4', 'roomDenial', 2);
    const made = Memory.targetRooms.W0N4;
    assert(made && made.type === 'roomDenial' && made.lowTower === 1, 'flag on: setTarget opens a stamped roomDenial under the pause');
    assert(made && made.waveLimit === 4 && made.boostTier === 'none', 'the op has waveLimit 4 and boostTier none, got ' + JSON.stringify(made));
    assert(made && made.boosts === undefined, 'the op asks for no boosts');

    INTEL.W0N5 = mkIntel(2, {name: 'W0N5'});
    targets.setTarget('W0N5', 'roomDenial', 3);
    assert(!Memory.targetRooms.W0N5, 'flag on: a two-tower room stays paused');

    Memory.targetRooms.W0N6 = {type: 'scout', tick: 1};
    INTEL.W0N6 = mkIntel(1, {name: 'W0N6'});
    targets.promoteToRoomDenial('W0N6');
    const promoted = Memory.targetRooms.W0N6;
    assert(promoted.type === 'roomDenial' && promoted.lowTower === 1 && promoted.waveLimit === 4,
        'promoteToRoomDenial promotes and stamps an eligible scout under the pause, got ' + JSON.stringify(promoted));
    assert(promoted.boosts === undefined, 'the promoted op is unboosted');
}

function testWiring() {
    const utilsSrc = read('default/modules/highCommand/hcUtils.js');
    assert(utilsSrc.indexOf("siegePause').siegesEnabled()") !== -1, 'hcUtils keeps the siege pause check');
    assert(utilsSrc.indexOf("require('siegeLowTower').eligible(intel)") !== -1, 'roomDenialLaunchOk asks the low-tower module');
    assert(utilsSrc.indexOf("require('siegeLowTower').enabled()") !== -1, 'isSiegeCounted checks the flag');
    assert(utilsSrc.indexOf('siegeLevel(Math.max(1, intel.towers || 0))') !== -1, 'the siege level uses at least one tower');

    const targets = read('default/modules/highCommand/hcTargets.js');
    assert(targets.indexOf("operation === 'roomDenial' && !siegePause.siegesEnabled() && !lowTowerOk") !== -1, 'setTarget has the low-tower exception');
    assert(targets.indexOf("'roomDenial promotion'") !== -1, 'promoteToRoomDenial keeps its pause note');
    assert(targets.indexOf('lowTowerEligible(room, operation)') !== -1, 'the targets use the low-tower check');
    assert(targets.indexOf("require('siegeLowTower').stamp(entry, intel, roomName)") !== -1, 'applyRoomDenialState stamps eligible ops (shared setTarget/promote path)');

    const manage = read('default/modules/highCommand/hcManageMilitary.js');
    assert(manage.indexOf("'active roomDenial'") !== -1 && manage.indexOf('dropSiegeQueue(k)') !== -1, 'the pause loop is kept');
    assert(manage.indexOf('lowTowerApplies(t, k)') !== -1, 'the pause loop spares an applying op');
    assert(manage.indexOf('sweepLowTower();') !== -1 && manage.indexOf('sweepLowTower();') < manage.indexOf("'active roomDenial'"), 'the sweep runs before the pause loop');
    assert(manage.indexOf('lt.sweep(Game.time)') !== -1, 'manageMilitary runs the sweep');
    assert(manage.indexOf('offensiveGate.applyDenialBackoff') !== -1 && manage.indexOf('stampOperationCooldown(key, target, true)') !== -1, 'a low-tower abort backs off and stamps the cooldown');
    assert(manage.indexOf("require('siegeReserve').clearHold(key)") !== -1, 'a low-tower abort clears the boost hold');
    assert(manage.indexOf('lt.handoff(target, intel, why)') !== -1, 'manageMilitary escalates a confirmed low-tower abort through handoff');
    assert(manage.indexOf("verdict !== 'abort:' + why") !== -1, 'manageMilitary only aborts when handoff returns abort:<why>');
    assert(manage.indexOf("why !== 'waves' && hasCommittedSquad(key)") === -1, 'manageMilitary does not skip a confirmed committed abort');

    const ltSrc = read('default/modules/siegeLowTower.js');
    assert(ltSrc.indexOf('handoff(op, intel, why)') !== -1, 'siegeLowTower sweep escalates through handoff');
    assert(ltSrc.indexOf("verdict === 'abort:' + why") !== -1, 'siegeLowTower sweep reports handoff aborts');
    assert(ltSrc.indexOf("verdict.indexOf('escalate:') === 0") !== -1, 'siegeLowTower sweep reports handoff escalations');
    assert(ltSrc.indexOf('clearLowTowerStamp(op)') !== -1, 'siegeLowTower escalation clears the unboosted stamp');

    const boostSrc = read('default/modules/highCommand/hcSiegeBoost.js');
    assert(boostSrc.indexOf("require('siegeLowTower').eligible(intel, intel.name)") !== -1, 'siegeAffordable skips the stock test for an eligible room');

    const ops = read('default/modules/highCommand/hcMilitaryOps.js');
    assert(ops.indexOf('lt.capOk(intel.name)') !== -1, 'canLaunchNewRoomDenial uses the low-tower cap');
    assert(ops.indexOf('bestSiegeLow') !== -1 && ops.indexOf('(r.towers || 0) > 0') !== -1, 'the planner auto-picks only one-tower low-tower rooms');
    assert(ops.indexOf("(r.towers || 0) !== 1") !== -1, 'a towerless room keeps the guard path');

    const scout = read('default/operations/operation.scout.js');
    assert(scout.indexOf('holdsAsDenial(Memory.targetRooms[room.name], room)') !== -1, 'a held low-tower op does not convert to guard');
    assert(scout.indexOf('!towerCount && !lowTowerHolds(room)') !== -1, 'conversion checks the low-tower hold');

    const spawn = read('default/modules/spawning/spawnGlobal.js');
    assert(spawn.indexOf("require('siegeLowTower').applies(operation, rdIntel, key)") !== -1, 'the roomDenial case asks the low-tower module');
    const start = spawn.indexOf('if (rdLow) {');
    const end = spawn.indexOf('} else if (rdTowers) {');
    assert(start !== -1 && end > start, 'the low-tower branch sits before the tower branch');
    const branch = start !== -1 && end > start ? spawn.slice(start, end) : '';
    assert(branch.indexOf('assignBoostTier(') === -1, 'the low-tower branch never calls assignBoostTier');
    assert(branch.indexOf("operation.boostTier = 'none'") !== -1, 'the branch sets boostTier none');
    assert(branch.indexOf('numberNeeded: 4,') !== -1 && branch.indexOf('misc: {waitFor: 4, boosts: []}') !== -1, 'the branch queues an unboosted quad');
    assert(branch.indexOf("role: 'longbowSquad'") !== -1, 'the quad is ranged longbowSquad');
    assert(branch.indexOf('militaryBudget.cappedWait(4, 4, ltGateOn)') !== -1 && branch.indexOf('ltCapped < 4') !== -1, 'a cap under four holds instead of shrinking');
    assert(branch.indexOf('lastObservation') !== -1 && branch.indexOf('CREEP_LIFE_TIME') !== -1, 'an unseen destination is scouted, not sieged');
    assert(branch.indexOf('siegeLaunchPlan(operation, key)') !== -1 && branch.indexOf("siegeWaveReady(key, 'roomDenial', 'ranged', 4)") !== -1, 'the branch keeps the launch plan and the wave check');
    assert(branch.indexOf("mode: 'lowtower'") !== -1 && branch.indexOf('queueSiegeRemotePressure(key, priority)') !== -1, 'the branch notes the wave and keeps remote pressure');
    assert(branch.indexOf("'lowtower '") !== -1, 'the branch stamps a queue reason');
}

function testSquadEngineTransit() {
    const src = read('default/modules/squadEngine.js');
    assert(src.indexOf('if (!members || members.length !== 4) return null;') === -1, 'transit guard: no fragile 4-body snapshot check in lowTowerTransitState');
    assert(src.indexOf('mem.initialFormUp || misc.sealed || sq.transit || sq.cross') !== -1, 'transit guard: committed transit is recorded on leader sq.transit/sq.cross');
    assert(src.indexOf('mem.sq.transit = {since: ltTransit.since') !== -1, 'transit guard: transit state persists on leader memory each guarded tick');
    const ltSrc = read('default/modules/siegeLowTower.js');
    assert(ltSrc.indexOf("!(committed ? latchedCover(op, name) : unboostedCovers(intel, name))") === -1, 'abortReason: committed cover uses the live verdict, not a permanent latch');
    assert(ltSrc.indexOf("op.higherTier || op.escalateTo") !== -1, 'handoff: a higher-tier op escalates instead of aborting');
}

function testConfirmedEscalation() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(1);
    body.damage = 900;
    let out = lt.sweep(Game.time);
    assert(out.length === 0, 'confirmed escalation: first committed cover fail is transient, sweep reports nothing, got ' + JSON.stringify(out));
    out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].key === 'W0N4' && out[0].why === 'cover' && out[0].verdict === 'abort:cover',
        'confirmed escalation: second consecutive cover fail escalates via handoff to abort, got ' + JSON.stringify(out));
    body.damage = 600;
    out = lt.sweep(Game.time);
    assert(out.length === 0, 'confirmed escalation: healthy re-read after a cover abort reports nothing, got ' + JSON.stringify(out));
    out = lt.sweep(Game.time);
    assert(out.length === 0, 'confirmed escalation: second clean live read clears the strike, got ' + JSON.stringify(out));

    const latchOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    INTEL.W0N4 = mkIntel(1);
    assert(lt.latchedCover(latchOp, 'W0N4') === true, 'latchedCover latches a covered committed op');
    assert(latchOp.lowTowerLatched === 1, 'latchedCover writes lowTowerLatched on first committed read');
    body.damage = 900;
    assert(lt.latchedCover(latchOp, 'W0N4') === false, 'latchedCover follows the live verdict after commit; the latch is diagnostic only');
    const openOp = {type: 'roomDenial', lowTower: 1};
    body.damage = 600;
    assert(lt.latchedCover(openOp, 'W0N4') === true, 'latchedCover returns the live verdict before commit');
    assert(openOp.lowTowerLatched === undefined, 'latchedCover does not latch an uncommitted op');
}

// CPU: the cover verdict is cached per room for COVER_TTL ticks; a tower-count
// change or the TTL refreshes it, so repeated planner/spawn asks cost one model call.
function testCoverCache() {
    global.SIEGE_LOWTOWER_ENABLED = true;
    lt._resetCacheForTest();
    let calls = 0;
    const orig = STUBS.bodySiegeBoosts.getSiegeTowerDamage;
    STUBS.bodySiegeBoosts.getSiegeTowerDamage = () => { calls++; return bodyRaw.damage; };
    bodyRaw.damage = 600;
    const intel = mkIntel(1);
    for (let i = 0; i < 5; i++) lt.unboostedCovers(intel, intel.name);
    assert(calls === 1, 'cover cache: five asks in one tick run the model once (' + calls + ')');
    bodyRaw.damage = 900;
    assert(lt.unboostedCovers(intel, intel.name) === true, 'cover cache: a cached verdict holds inside the TTL');
    const t0 = Game.time;
    Game.time = t0 + 100;
    assert(lt.unboostedCovers(intel, intel.name) === false, 'cover cache: the verdict refreshes after the TTL');
    Game.time = t0;
    lt._resetCacheForTest();
    bodyRaw.damage = 600;
    lt.unboostedCovers(intel, intel.name);
    const before = calls;
    lt.unboostedCovers(mkIntel(0), intel.name);
    assert(calls === before + 1, 'cover cache: a new tower count re-runs the model');
    STUBS.bodySiegeBoosts.getSiegeTowerDamage = orig;
    lt._resetCacheForTest();
    delete global.SIEGE_LOWTOWER_ENABLED;
}

function testCoverReReadGating() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    // A stamped committed op that grows past one tower must escalate/abort
    // on the second sweep; a missing-intel or hot cover re-read must not
    // reset the strike. Only two clean cover re-reads clear it.
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    INTEL.W0N4 = mkIntel(1);
    body.damage = 600;
    assert(lt.abortReason(op, mkIntel(2), Game.time) === '', 're-read gating: first tower-growth strike waits');
    assert(lt.abortReason(op, null, Game.time) === '', 're-read gating: missing intel does not abort or clear');
    assert(lt.abortReason(op, mkIntel(2), Game.time) === 'towers', 're-read gating: tower growth aborts on second bad read after missing intel');
    const hotOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(hotOp, mkIntel(2), Game.time) === '', 're-read gating: hot-op first tower strike waits');
    body.damage = 900;
    assert(lt.abortReason(hotOp, mkIntel(1), Game.time) === 'cover', 're-read gating: hot cover re-read is a second consecutive bad sweep and escalates as cover instead of clearing the strike');
    body.damage = 600;
    assert(lt.abortReason(hotOp, mkIntel(2), Game.time) === 'towers', 're-read gating: tower growth aborts after hot re-read');
    const coverOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 900;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 're-read gating: first cover fail waits');
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === 'cover', 're-read gating: persistent cover fail aborts');
    assert(lt.handoff(coverOp, mkIntel(1), 'cover') === 'abort:cover', 're-read gating: cover fail escalates through handoff');
    body.damage = 600;
}

function testEscalationSweep() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const op = {type: 'roomDenial', lowTower: 1, committed: 1, higherTier: 'boostedQuad'};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(2);
    let out = lt.sweep(Game.time);
    assert(out.length === 0 && op.lowTower === 1, 'escalation: first committed tower strike is transient, stamp kept');
    out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].why === 'towers' && out[0].verdict === 'escalate:boostedQuad',
        'escalation: sustained tower growth hands off, got ' + JSON.stringify(out));
    assert(op.lowTower === undefined && op.boostTier === undefined,
        'escalation: unboosted stamp cleared so no further unboosted waves launch');
    const abortOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    Memory.targetRooms.W0N5 = abortOp;
    INTEL.W0N5 = mkIntel(2, {name: 'W0N5'});
    lt.sweep(Game.time);
    out = lt.sweep(Game.time);
    assert(out.some((e) => e.key === 'W0N5' && e.verdict === 'abort:towers'),
        'escalation: no higher tier aborts the low-tower op, got ' + JSON.stringify(out));
}

testFlagOff();
testEligibility();
testLaunchGate();
testSeededAndSweep();
testAbort();
testCap();
testPauseLoopAndConversion();
testSiegeAffordable();
testTargets();
testWiring();
testSquadEngineTransit();
testConfirmedEscalation();
testCoverCache();
testCoverReReadGating();
testEscalationSweep();

Module.prototype.require = origRequire;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('PASS siege-lowtower-harness ok');
