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
    body.damage = null;
    const towerlessOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    assert(lt.abortReason(towerlessOp, mkIntel(0), Game.time) === '', 'fresh abort read: a towerless room with no modeled damage is covered, not a cover abort');
    assert(lt.abortReason(towerlessOp, mkIntel(0), Game.time) === '', 'fresh abort read: a second towerless read still does not abort');
    body.damage = 600;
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
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'a healthy live re-read after a latched fail does not abort');
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'second clean re-read clears the strike');
    body.damage = 900;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'a sustained live fail after recovery waits one sweep again');
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === 'cover', 'a sustained live fail confirms on the second sweep');

    const okOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === '', 'committed covered dump does not abort');
    body.damage = 900;
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === '', 'a single transient hot dump does not abort a committed wave');
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === 'cover', 'a sustained hot dump confirms and aborts a committed wave');
    body.damage = 600;

    const strikeOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(strikeOp, mkIntel(2), Game.time) === '', 'first tower strike waits');
    assert(lt.abortReason(strikeOp, mkIntel(1), Game.time) === '', 'one clean read does not clear the strike');
    assert(lt.abortReason(strikeOp, mkIntel(1), Game.time) === '', 'two clean reads clear the strike');
    assert(lt.abortReason(strikeOp, mkIntel(2), Game.time) === '', 'after clear, tower growth waits one sweep again');

    committed.lowTowerStrike = 0;
    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'hold:cover', 'handoff holds a committed wave on a not-yet-sustained read');
    committed.lowTowerStrike = 2;
    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'escalate:cover', 'handoff escalates a sustained auto failure to the boosted tier');
    const manualCommitted = {type: 'roomDenial', lowTower: 1, committed: 1, manual: true, lowTowerStrike: 2};
    assert(lt.handoff(manualCommitted, INTEL.W0N4, 'cover') === 'abort:cover', 'handoff aborts a sustained manual failure');
    committed.lowTowerStrike = 0;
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
    assert(manage.indexOf('lt.sweep(Game.time, {') !== -1, 'manageMilitary runs the sweep with tier availability');
    assert(manage.indexOf('strongerTierAvailable: siegePause.siegesEnabled()') !== -1, 'the handoff knows whether a stronger tier can launch');
    assert(manage.indexOf('offensiveGate.applyDenialBackoff') !== -1 && manage.indexOf('stampOperationCooldown(key, target, true)') !== -1, 'a low-tower abort backs off and stamps the cooldown');
    assert(manage.indexOf("require('siegeReserve').clearHold(key)") !== -1, 'a low-tower abort clears the boost hold');
    assert(manage.indexOf('lt.handoff(target, intel, why)') === -1, 'manageMilitary does not re-decide handoff (single point in siegeLowTower.sweep)');
    assert(manage.indexOf('aborts[i].verdict') !== -1, 'manageMilitary acts on the sweep verdict verbatim');
    assert(manage.indexOf('escalateLowTowerOp(key, why)') !== -1, 'manageMilitary escalates a sustained low-tower failure to the boosted tier');
    assert(manage.indexOf("verdict !== 'abort:' + why") !== -1, 'manageMilitary only aborts on an abort verdict');
    assert(manage.indexOf("why !== 'waves' && hasCommittedSquad(key)") === -1, 'manageMilitary does not skip a confirmed committed abort');
    assert(manage.indexOf('transitHeld') === -1, 'transit protection lives in the handoff, not a second guard in manageMilitary');

    const ltSrc = read('default/modules/siegeLowTower.js');
    assert(ltSrc.indexOf('handoff(op, intel, why, {') !== -1, 'siegeLowTower sweep escalates through handoff');
    assert(ltSrc.indexOf('intelFresh(intel, name, t)') !== -1, 'stale intel cannot add an abort strike');
    assert(ltSrc.indexOf("verdict !== 'hold:' + why") !== -1, 'siegeLowTower sweep reports handoff abort/escalate verdicts, not holds');
    assert(ltSrc.indexOf("return 'escalate:' + reason") !== -1, 'handoff escalates a sustained auto failure to the boosted tier');
    assert(ltSrc.indexOf("return 'hold:' + reason") !== -1, 'handoff holds a not-yet-sustained committed read');
    assert(ltSrc.indexOf('coverVerdict(intel, name)') !== -1, 'abortReason confirms cover with a fresh (uncached) read so two strikes are independent');
    assert(ltSrc.indexOf('lowTowerLatched === 1') !== -1, 'latchedCover freezes a covered commit snapshot for movement decisions');
    assert(ltSrc.indexOf('towerCount === 0') !== -1, 'coverVerdict defaults the tower count from intel so a fresh towerless read is covered, not failed closed');
    assert(ltSrc.indexOf('coverVerdict(intel, dest)') !== -1, 'latchCover takes a fresh snapshot at commit, never the cached planner verdict');
    assert(ltSrc.indexOf('transitReleaseReady(members, dest)') !== -1, 'siegeLowTower owns the transit release definition');
    assert(ltSrc.indexOf('TRANSIT_INLAND_DEPTH') !== -1, 'siegeLowTower defines the safely-inland depth for transit release');

    const engineSrc = read('default/modules/squadEngine.js');
    assert(engineSrc.indexOf('x < 3 || y < 3 || x > 46 || y > 46') !== -1, 'low-tower transit release still requires a safely inland square (depth>=3) for the full release');
    assert(engineSrc.indexOf('transitReleaseReady') !== -1, 'squadEngine releases low-tower transit only through the centralized release check');
    assert(engineSrc.indexOf('lowTowerTransit: !!ltCrossing') !== -1, 'squadEngine separates crossing suppression from live dest combat');
    assert(engineSrc.indexOf('TRANSIT_STALL_TICKS = 12') !== -1 && engineSrc.indexOf('crossStale') !== -1, 'a blocked transit lane replans instead of holding indefinitely');
    assert(engineSrc.indexOf("why = 'lowtower-transit'") !== -1, 'stepPhase cannot flip a held transit to retreat/pullback while crossing');
    assert(engineSrc.indexOf('lowTowerTransitState') !== -1, 'squadEngine keeps the low-tower transit state');
    assert(engineSrc.indexOf('fileCross') !== -1, 'a gave-up file crosses in roll mode instead of holding on its staging tiles');
    assert(engineSrc.indexOf('stage-stall') !== -1, 'fileToExit steps forward when the staging count stalls instead of holding at the door forever');
    assert(engineSrc.indexOf('ltTransitReleased') !== -1, 'squadEngine latches low-tower transit release');
    assert(engineSrc.indexOf('minDepthAll >= 2') !== -1, 'squadEngine ends transit protection once the quad is across (off the arrival ring)');

    const roleSrc = read('default/roles/role.longbowSquad.js');
    assert(roleSrc.indexOf('this.unjamSpawnApron();') !== -1, 'performRoleActions unjams before the muster/boost walk');
    assert(roleSrc.indexOf('if (unjammed) return;') === -1, 'unjam no longer starves the muster/boost walk for a tick');
    assert(roleSrc.indexOf('m.pos.x < 3 || m.pos.y < 3 || m.pos.x > 46 || m.pos.y > 46') !== -1, 'role low-tower transit mirrors the engine safely-inland check instead of ending on the exit ring');
    assert(roleSrc.indexOf('lowTowerTransitReleaseReady') !== -1, 'role releases low-tower transit only when the full quad is together inland');
    assert(roleSrc.indexOf('transitReleaseReady') !== -1, 'role uses the centralized siegeLowTower transit release check');
    assert(roleSrc.indexOf('ltTransitReleased') !== -1, 'role latches low-tower transit release so a pullback to the door does not re-engage transit');
    assert(roleSrc.indexOf('damageOverHeal = false') === -1, 'role does not suppress the live dest forecast for a committed low-tower quad');
    assert(roleSrc.indexOf('lowTowerMusterTimeoutReady') !== -1, 'role releases a spawned low-tower wave after the muster timeout instead of stalling at the pad');
    assert(roleSrc.indexOf('LOW_TOWER_MUSTER_TIMEOUT = 12') !== -1, 'the low-tower muster fallback is bounded');
    assert(roleSrc.indexOf('this.formingGiveUp(creep)') !== -1, 'low-tower muster uses the forming abort path');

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
    assert(branch.indexOf('siegeLaunchPlan(operation, key)') !== -1 && branch.indexOf("siegeWaveReady(key, 'roomDenial', 'ranged', 4);") !== -1, 'the branch keeps the launch plan and runs the wave check without gating the unboosted queue on it');
    assert(branch.indexOf("mode: 'lowtower'") !== -1 && branch.indexOf('queueSiegeRemotePressure(key, priority)') !== -1, 'the branch notes the wave and keeps remote pressure');
    assert(branch.indexOf("'lowtower '") !== -1, 'the branch stamps a queue reason');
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
    assert(out.length === 1 && out[0].key === 'W0N4' && out[0].why === 'cover' && out[0].verdict === 'escalate:cover',
        'confirmed escalation: second consecutive cover fail escalates via handoff to the boosted tier, got ' + JSON.stringify(out));
    body.damage = 600;
    out = lt.sweep(Game.time);
    assert(out.length === 0, 'confirmed escalation: a healthy live re-read does not keep aborting a latched fail, got ' + JSON.stringify(out));
    out = lt.sweep(Game.time);
    assert(out.length === 0, 'confirmed escalation: second clean sweep clears the strike, got ' + JSON.stringify(out));

    const latchOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    INTEL.W0N4 = mkIntel(1);
    assert(lt.latchedCover(latchOp, 'W0N4') === true, 'latchedCover returns the covered verdict for a committed op');
    assert(latchOp.lowTowerLatched === 1, 'latchedCover writes the commit snapshot on first committed read');
    body.damage = 900;
    assert(lt.latchedCover(latchOp, 'W0N4') === true, 'latchedCover freezes a covered commit snapshot: a transient live spike does not flip movement/retreat decisions');
    assert(latchOp.lowTowerLatched === 1, 'the covered commit snapshot is stable for movement decisions');
    assert(lt.abortReason(latchOp, INTEL.W0N4, Game.time) === '', 'abort sweep: first fresh cover fail waits (one strike)');
    assert(lt.abortReason(latchOp, INTEL.W0N4, Game.time) === 'cover', 'abort sweep: second consecutive fresh cover fail confirms and reaches handoff');
    body.damage = 600;
    const recOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 900;
    assert(lt.latchedCover(recOp, 'W0N4') === false && recOp.lowTowerLatched === 0, 'an uncovered commit snapshot is frozen for movement decisions');
    body.damage = 600;
    assert(lt.latchedCover(recOp, 'W0N4') === false && recOp.lowTowerLatched === 0, 'live recovery does not flip the movement verdict; the abort sweep clears its own strikes instead');
    assert(lt.abortReason(recOp, INTEL.W0N4, Game.time) === '', 'abort sweep: live recovery does not abort an uncovered snapshot');
    body.damage = 900;
    assert(lt.latchedCover(recOp, 'W0N4') === false, 'a sustained live fail still does not flip the movement verdict; only the sweep escalates');
    body.damage = 600;
    const openOp = {type: 'roomDenial', lowTower: 1};
    body.damage = 600;
    assert(lt.latchedCover(openOp, 'W0N4') === true, 'latchedCover returns the live verdict before commit');
    assert(openOp.lowTowerLatched === undefined, 'latchedCover does not latch an uncommitted op');

    // Fresh abort reads: a cached covered verdict must not hide a sustained
    // live failure from the sweep, and a cached spike must not count twice.
    const freshOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    lt._resetCacheForTest();
    assert(lt.unboostedCovers(INTEL.W0N4, 'W0N4') === true, 'fresh-read setup: cover verdict caches covered');
    bodyRaw.damage = 900;
    assert(lt.unboostedCovers(INTEL.W0N4, 'W0N4') === true, 'fresh-read setup: cached verdict still holds inside the TTL');
    assert(lt.abortReason(freshOp, INTEL.W0N4, Game.time) === '', 'fresh abort read: first live fail waits despite the cached covered verdict');
    assert(lt.abortReason(freshOp, INTEL.W0N4, Game.time) === 'cover', 'fresh abort read: second consecutive live fail confirms');
    bodyRaw.damage = 600;
    lt._resetCacheForTest();
    body.damage = 600;
}

// CPU: the cover verdict is cached per room for COVER_TTL ticks; a tower-count
// change or the TTL refreshes it, so repeated planner/spawn asks cost one model call.
function testStaleAndAvailability() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const staleOp = {type: 'roomDenial', lowTower: 1, committed: 1, lowTowerStrike: 1};
    const staleIntel = mkIntel(2, {lastObservation: Game.time - 1000});
    assert(lt.abortReason(staleOp, staleIntel, Game.time) === '', 'a stale tower read cannot abort a committed wave');
    assert((staleOp.lowTowerStrike || 0) === 0, 'a stale read breaks the consecutive-fresh-strike streak');

    const auto = {type: 'roomDenial', lowTower: 1, committed: 1, lowTowerStrike: 2};
    assert(lt.handoff(auto, mkIntel(1), 'cover', {strongerTierAvailable: false}) === 'abort:cover',
        'a sustained auto failure aborts when no stronger tier can launch');
    assert(lt.handoff(auto, mkIntel(1), 'cover', {strongerTierAvailable: true}) === 'escalate:cover',
        'a sustained auto failure escalates when a stronger tier is available');
    assert(lt.handoff(auto, mkIntel(1), 'cover', {stale: true}) === 'hold:stale',
        'a stale handoff read holds even when an older strike exists');

    const swept = {type: 'roomDenial', lowTower: 1, committed: 1};
    Memory.targetRooms.W0N4 = swept;
    INTEL.W0N4 = mkIntel(1);
    body.damage = 900;
    let out = lt.sweep(Game.time, {strongerTierAvailable: false});
    assert(out.length === 0, 'availability sweep: the first fresh cover failure is transient');
    out = lt.sweep(Game.time, {strongerTierAvailable: false});
    assert(out.length === 1 && out[0].verdict === 'abort:cover',
        'availability sweep: a sustained failure aborts when escalation is unavailable, got ' + JSON.stringify(out));
    body.damage = 600;
}

function testTransitHeld() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    const split = [
        {room: 'W0N4', x: 24, y: 49}, {room: 'W0N4', x: 25, y: 49},
        {room: 'W0N1', x: 24, y: 0}, {room: 'W0N1', x: 25, y: 0},
    ];
    assert(lt.transitReleaseReady(split, 'W0N4') === false, 'transit: a split quad at the exit is not released');
    assert(lt.transitHeld(op, 'W0N4', split) === true, 'transit: a committed split quad is held through the crossing');
    const ringSquare = [
        {room: 'W0N4', x: 24, y: 48}, {room: 'W0N4', x: 25, y: 48},
        {room: 'W0N4', x: 24, y: 47}, {room: 'W0N4', x: 25, y: 47},
    ];
    assert(lt.transitReleaseReady(ringSquare, 'W0N4') === false, 'transit: a square on the arrival ring (depth 1-2) is not released');
    assert(lt.transitHeld(op, 'W0N4', ringSquare) === true, 'transit: the reform window on the ring stays held');
    const lineInland = [
        {room: 'W0N4', x: 23, y: 46}, {room: 'W0N4', x: 24, y: 46},
        {room: 'W0N4', x: 25, y: 46}, {room: 'W0N4', x: 26, y: 46},
    ];
    assert(lt.transitReleaseReady(lineInland, 'W0N4') === false, 'transit: an inland line is not together, so it is not released');
    const squareInland = [
        {room: 'W0N4', x: 24, y: 46}, {room: 'W0N4', x: 25, y: 46},
        {room: 'W0N4', x: 24, y: 45}, {room: 'W0N4', x: 25, y: 45},
    ];
    assert(lt.transitReleaseReady(squareInland, 'W0N4') === true, 'transit: a full square safely inland releases transit');
    assert(lt.transitHeld(op, 'W0N4', squareInland) === false, 'transit: a released quad is no longer held');
    assert(lt.transitHeld(op, 'W0N4', squareInland.slice(0, 3)) === false, 'transit: a remnant (<4) falls back to normal handling');
    assert(lt.transitHeld({type: 'roomDenial', lowTower: 1}, 'W0N4', split) === false, 'transit: an uncommitted op is not held');
    assert(lt.transitHeld(op, 'W0N4') === true, 'transit: without members the committed op stays held until noteTransitReleased');
    lt.noteTransitReleased(op);
    assert(lt.transitHeld(op, 'W0N4') === false, 'transit: noteTransitReleased clears the hold for the sweep');
    // Sticky cover snapshot (restored expectation): a transient live
    // recovery must not flip a committed uncovered snapshot, and a
    // transient spike must not flip a covered one. Only the two-strike
    // sweep escalates.
    const sticky = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 900;
    INTEL.W0N4 = mkIntel(1);
    assert(lt.latchedCover(sticky, 'W0N4') === false, 'sticky: an uncovered commit snapshot is frozen');
    body.damage = 600;
    assert(lt.latchedCover(sticky, 'W0N4') === false, 'sticky: live recovery does not flip the frozen snapshot');
    body.damage = 600;
    delete global.SIEGE_LOWTOWER_ENABLED;
}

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

function testHandoff() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const auto = {type: 'roomDenial', lowTower: 1, committed: 1};
    assert(lt.handoff(auto, mkIntel(1), 'cover') === 'hold:cover', 'handoff: committed, strike<2 holds');
    auto.lowTowerStrike = 1;
    assert(lt.handoff(auto, mkIntel(1), 'towers') === 'hold:towers', 'handoff: one strike still holds');
    auto.lowTowerStrike = 2;
    assert(lt.handoff(auto, mkIntel(1), 'cover') === 'escalate:cover', 'handoff: sustained auto cover failure escalates');
    assert(lt.handoff(auto, mkIntel(2), 'towers') === 'escalate:towers', 'handoff: sustained auto tower growth escalates');
    const manual = {type: 'roomDenial', lowTower: 1, committed: 1, manual: true, lowTowerStrike: 2};
    assert(lt.handoff(manual, mkIntel(1), 'cover') === 'abort:cover', 'handoff: sustained manual failure aborts');
    const uncommitted = {type: 'roomDenial', lowTower: 1};
    assert(lt.handoff(uncommitted, mkIntel(1), 'cover') === 'escalate:cover', 'handoff: uncommitted auto failure escalates (nothing out)');
    const uncommittedManual = {type: 'roomDenial', lowTower: 1, manual: true};
    assert(lt.handoff(uncommittedManual, mkIntel(1), 'towers') === 'abort:towers', 'handoff: uncommitted manual failure aborts');
    assert(lt.handoff(auto, mkIntel(1), '') === '', 'handoff: no reason is empty');
    assert(lt.handoff(auto, mkIntel(1), 'waves') === 'escalate:waves', 'handoff: wave limit on an auto op escalates to boosted tier');
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(1);
    body.damage = 900;
    let out = lt.sweep(Game.time);
    assert(out.length === 0, 'handoff sweep: first committed cover fail holds, got ' + JSON.stringify(out));
    out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].verdict === 'escalate:cover', 'handoff sweep: second sustained fail escalates, got ' + JSON.stringify(out));
    body.damage = 600;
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
testConfirmedEscalation();
testTransitHeld();
testCoverCache();
testHandoff();
testStaleAndAvailability();

Module.prototype.require = origRequire;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('PASS siege-lowtower-harness ok');
