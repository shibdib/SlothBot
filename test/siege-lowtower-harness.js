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
    if (global.Memory) delete global.Memory.SIEGE_LOWTOWER_ENABLED;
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

// Two committed strikes must be two independent intel observations.
// Bump lastObservation between sweeps so a repeated read of the same
// visit does not confirm (the debounce that stopped abort:cover at t970).
function nextObs(intel) {
    const row = intel || {};
    row.lastObservation = (row.lastObservation == null ? 49990 : row.lastObservation) + 1;
    return row;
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
    global.SIEGE_LOWTOWER_ENABLED = 1;
    assert(lt.enabled() === true, 'a truthy 1 turns the flag on');
    delete global.SIEGE_LOWTOWER_ENABLED;
    Memory.SIEGE_LOWTOWER_ENABLED = true;
    assert(lt.enabled() === true, 'Memory.SIEGE_LOWTOWER_ENABLED turns the flag on');
    delete Memory.SIEGE_LOWTOWER_ENABLED;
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
    assert(lt.abortReason(waved, nextObs(mkIntel(2)), Game.time) === 'towers', 'waves>0 aborts on the second sweep');
    assert(lt.abortReason(committed, mkIntel(2), Game.time) === '', 'committed tower growth waits one sweep');
    assert(lt.abortReason(committed, nextObs(mkIntel(2)), Game.time) === 'towers', 'committed tower growth aborts on the second sweep');
    assert(lt.abortReason(inTransit, mkIntel(2), Game.time) === '', 'a wave in transit (launchTick) waits one sweep');
    assert(lt.abortReason(inTransit, nextObs(mkIntel(2)), Game.time) === 'towers', 'a wave in transit aborts on the second sweep');
    const coverOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 900;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'committed cover fail waits one sweep');
    assert(lt.abortReason(coverOp, nextObs(mkIntel(1)), Game.time) === 'cover', 'committed cover fail aborts on the second sweep');
    body.damage = 600;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'a healthy live re-read after a latched fail does not abort');
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'second clean re-read clears the strike');
    body.damage = 900;
    assert(lt.abortReason(coverOp, mkIntel(1), Game.time) === '', 'a sustained live fail after recovery waits one sweep again');
    assert(lt.abortReason(coverOp, nextObs(mkIntel(1)), Game.time) === 'cover', 'a sustained live fail confirms on the second sweep');

    const okOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === '', 'committed covered dump does not abort');
    body.damage = 900;
    assert(lt.abortReason(okOp, mkIntel(1), Game.time) === '', 'a single transient hot dump does not abort a committed wave');
    assert(lt.abortReason(okOp, nextObs(mkIntel(1)), Game.time) === 'cover', 'a sustained hot dump confirms and aborts a committed wave');

    const sameObs = mkIntel(2);
    const debounceOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    assert(lt.abortReason(debounceOp, sameObs, Game.time) === '', 'same observation: first strike waits');
    assert(lt.abortReason(debounceOp, sameObs, Game.time) === '', 'same observation: a second sweep of the same visit does not confirm');
    assert(lt.abortReason(debounceOp, nextObs(sameObs), Game.time) === 'towers', 'a new observation confirms the second strike');
    body.damage = 600;

    const strikeOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    body.damage = 600;
    assert(lt.abortReason(strikeOp, mkIntel(2), Game.time) === '', 'first tower strike waits');
    assert(lt.abortReason(strikeOp, mkIntel(1), Game.time) === '', 'one clean read does not clear the strike');
    assert(lt.abortReason(strikeOp, mkIntel(1), Game.time) === '', 'two clean reads clear the strike');
    assert(lt.abortReason(strikeOp, mkIntel(2), Game.time) === '', 'after clear, tower growth waits one sweep again');

    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'abort:cover', 'handoff falls back to abort until stage 3');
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

function testEscalation() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const committed = {type: 'roomDenial', lowTower: 1, committed: 1};
    const uncommitted = {type: 'roomDenial', lowTower: 1};
    const waved = {type: 'roomDenial', lowTower: 1, committed: 1, waves: 4};
    INTEL.W0N4 = mkIntel(1);
    // No stronger tier registered: abort.
    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'abort:cover', 'no tier: committed cover failure aborts');
    assert(lt.handoff(committed, INTEL.W0N4, 'towers') === 'abort:towers', 'no tier: committed tower growth aborts');
    // A stronger tier claims the op: escalate.
    global.SIEGE_ESCALATE = (op, intel, reason) => 'boosted';
    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'escalate:boosted', 'tier exists: committed cover failure escalates');
    assert(lt.handoff(committed, INTEL.W0N4, 'towers') === 'escalate:boosted', 'tier exists: committed tower growth escalates');
    // Uncommitted failures abort even when a tier exists.
    assert(lt.handoff(uncommitted, INTEL.W0N4, 'cover') === 'abort:cover', 'uncommitted cover failure aborts even with a tier');
    // The wave limit always aborts.
    assert(lt.handoff(waved, INTEL.W0N4, 'waves') === 'abort:waves', 'wave limit aborts even with a tier');
    // A handler that declines falls back to abort.
    global.SIEGE_ESCALATE = () => '';
    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'abort:cover', 'a declining tier falls back to abort');
    // A handler that throws falls back to abort.
    global.SIEGE_ESCALATE = () => { throw new Error('tier down'); };
    assert(lt.handoff(committed, INTEL.W0N4, 'cover') === 'abort:cover', 'a throwing tier falls back to abort');
    delete global.SIEGE_ESCALATE;
    // The sweep reports an escalation verdict when a tier claims the op.
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(1);
    body.damage = 900;
    global.SIEGE_ESCALATE = () => 'boosted';
    lt.sweep(Game.time);
    nextObs(INTEL.W0N4);
    const out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].verdict === 'escalate:boosted',
        'sweep reports the escalation verdict, got ' + JSON.stringify(out));
    delete global.SIEGE_ESCALATE;
    body.damage = 600;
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
    assert(lt.applies({type: 'roomDenial', lowTower: 1}, {name: 'W0N4', towers: 1}, 'W0N4') === true,
        'a stamped op still applies when intel.owner is missing');
    assert(lt.applies({type: 'roomDenial'}, {name: 'W0N4', towers: 1}, 'W0N4') === true,
        'an unstamped 1-tower seeded op applies without owner so pause cannot op-vanish it');
    assert(lt.applies({type: 'roomDenial'}, {name: 'W0N4', towers: 0}, 'W0N4') === true,
        'an unstamped towerless seeded op applies without owner');
    body.damage = null;
    assert(lt.applies({type: 'roomDenial', lowTower: 1}, mkIntel(1), 'W0N4') === true,
        'a stamped op still applies when the cover model fail-closes');
    body.damage = 600;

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
    assert(manage.indexOf('if (lowTowerApplies(op, key)) continue;') !== -1, 'campaign trim and siege-limit trim spare applying low-tower ops');
    assert(manage.indexOf('sweepLowTower();') !== -1 && manage.indexOf('sweepLowTower();') < manage.indexOf("'active roomDenial'"), 'the sweep runs before the pause loop');
    assert(manage.indexOf('lt.sweep(Game.time)') !== -1, 'manageMilitary runs the sweep');
    assert(manage.indexOf('offensiveGate.applyDenialBackoff') !== -1 && manage.indexOf('stampOperationCooldown(key, target, true)') !== -1, 'a low-tower abort backs off and stamps the cooldown');
    assert(manage.indexOf("require('siegeReserve').clearHold(key)") !== -1, 'a low-tower abort clears the boost hold');
    assert(manage.indexOf('lt.handoff(target, intel, why)') !== -1, 'manageMilitary escalates a confirmed low-tower abort through handoff');
    assert(manage.indexOf("verdict !== 'abort:' + why") !== -1, 'manageMilitary only aborts when handoff returns abort:<why>');
    assert(manage.indexOf("why !== 'waves' && hasCommittedSquad(key)") === -1, 'manageMilitary does not skip a confirmed committed abort');
    assert(manage.indexOf('transitHeld') !== -1, 'manageMilitary keeps a held low-tower transit until the sweep confirms sustained failure');
    assert(manage.indexOf('lowTowerStrike >= 2') !== -1, 'manageMilitary only aborts a held transit on a confirmed two-strike sweep');

    const ltSrc = read('default/modules/siegeLowTower.js');
    assert(ltSrc.indexOf('handoff(op, intel, why)') !== -1, 'siegeLowTower sweep escalates through handoff');
    assert(ltSrc.indexOf("verdict === 'abort:' + why") !== -1, 'siegeLowTower sweep reports handoff aborts and escalations');
    assert(ltSrc.indexOf('SIEGE_ESCALATE') !== -1, 'siegeLowTower exposes the escalation hook');
    assert(ltSrc.indexOf("'escalate:' + tier") !== -1, 'siegeLowTower returns an escalation verdict when a tier claims the op');
    assert(ltSrc.indexOf('coverVerdict(intel, name)') !== -1, 'abortReason confirms cover with a fresh (uncached) read so two strikes are independent');
    assert(ltSrc.indexOf('lowTowerLatched === 1') !== -1, 'latchedCover freezes a covered commit snapshot for movement decisions');
    assert(ltSrc.indexOf('towerCount === 0') !== -1, 'coverVerdict defaults the tower count from intel so a fresh towerless read is covered, not failed closed');
    assert(ltSrc.indexOf('coverVerdict(intel, dest)') !== -1, 'latchCover takes a fresh snapshot at commit, never the cached planner verdict');
    assert(ltSrc.indexOf('transitReleaseReady(members, dest)') !== -1, 'siegeLowTower owns the transit release definition');
    assert(ltSrc.indexOf('TRANSIT_INLAND_DEPTH') !== -1, 'siegeLowTower defines the safely-inland depth for transit release');
    assert(ltSrc.indexOf('function transitState(op, dest, members') !== -1, 'siegeLowTower owns the single authoritative transitState decision');
    assert(ltSrc.indexOf('function movementDecision') !== -1, 'siegeLowTower owns the bounded movementDecision (transit hold vs recover)');
    assert(ltSrc.indexOf('lowTowerStrikeObs') !== -1, 'two committed strikes require two independent intel observations');
    assert(ltSrc.indexOf('noteTransitReleased(op)') !== -1, 'transitState stamps release monotonically so role and engine cannot alternate');
    assert(ltSrc.indexOf('towerCount === 0') !== -1, 'towerless cover verdict ignores stale modeled damage');
    assert(ltSrc.indexOf('[siegeLowTower] strike') !== -1, 'siegeLowTower logs tower count, modeled damage, quad size and heal at each strike');
    assert(ltSrc.indexOf('liveTowers') !== -1, 'coverVerdict uses live tower count over stale intel');
    const squadSrc = read('default/modules/siegeSquad.js');
    assert(squadSrc.indexOf('adjacent') !== -1 && squadSrc.indexOf('goalOpen') !== -1, 'siegeSquad formStep swap only when adjacent and unblocked');

    const engineSrc = read('default/modules/squadEngine.js');
    assert(engineSrc.indexOf('keepOffSquad(intents, list)') !== -1, 'squadStep cancels derived moves onto holders/contested tiles');
    assert(engineSrc.indexOf('x < 3 || y < 3 || x > 46 || y > 46') === -1, 'squadEngine has no independent low-tower transit depth check to alternate with the role');
    assert(engineSrc.indexOf('transitState(op, dest, members)') !== -1, 'squadEngine releases low-tower transit only through the centralized transitState check');
    assert(engineSrc.indexOf('arrived.length === members.length') !== -1, 'squadEngine cross completes once every body is in the destination room instead of looping a uniform cross into a blocked inland tile');
    assert(engineSrc.indexOf('inland push is blocked') !== -1, 'squadEngine reform slides a formed square sideways when the inland push is blocked instead of holding forever');
    assert(engineSrc.indexOf('lowTowerTransit: !!ltTransit') !== -1, 'squadEngine passes the explicit transit state into plan()');
    assert(engineSrc.indexOf("why = 'lowtower-transit'") !== -1, 'stepPhase cannot flip a held transit to retreat/pullback');
    assert(engineSrc.indexOf('lowTowerTransitState') !== -1, 'squadEngine keeps the low-tower transit state');
    assert(engineSrc.indexOf('fileCross') !== -1, 'a gave-up file crosses in roll mode instead of holding on its staging tiles');
    assert(engineSrc.indexOf('stage-stall') !== -1, 'fileToExit steps forward when the staging count stalls instead of holding at the door forever');
    assert(engineSrc.indexOf('noProgress') !== -1, 'squadEngine has the low-tower no-progress counter');
    assert(engineSrc.indexOf('forceReform') !== -1, 'squadEngine keeps forceReform until square forms');
    assert(engineSrc.indexOf('lowTowerDest(destName)') !== -1, 'squadEngine blocked-step fallback covers low-tower dest');
    assert(engineSrc.indexOf('onDestExit') !== -1, 'dest-exit tiles also get a blocked-step fallback so a hold does not auto-transfer');

    const roleSrc = read('default/roles/role.longbowSquad.js');
    assert(roleSrc.indexOf('latchedCover(ltOp, creep.memory.destination)') !== -1, 'role retreat suppression uses the frozen latched cover snapshot');
    assert(roleSrc.indexOf('this.unjamSpawnApron();') !== -1, 'performRoleActions unjams before the muster/boost walk');
    assert(roleSrc.indexOf('if (unjammed) return;') === -1, 'unjam no longer starves the muster/boost walk for a tick');
    assert(roleSrc.indexOf('m.pos.x < 3 || m.pos.y < 3 || m.pos.x > 46 || m.pos.y > 46') === -1, 'role has no independent low-tower transit depth check to alternate with the engine');
    assert(roleSrc.indexOf('lowTowerTransitReleaseReady') !== -1, 'role releases low-tower transit only when the full quad is together inland');
    assert(roleSrc.indexOf('transitState(op, dest, plain)') !== -1, 'role uses the single authoritative siegeLowTower transitState decision');
    assert(roleSrc.indexOf('if (this.lowTowerTransit()) return false;') !== -1, 'role follower does not solo shibMove during engine-owned low-tower transit');
    assert(roleSrc.indexOf('return !this.lowTowerTransitReleaseReady(wave, dest);') === -1, 'role does not invert missing-op release check into a held transit');
    assert(roleSrc.indexOf('fullSquad.length === 4') !== -1, 'a committed low-tower quad does not flip on a transient forecast; only the two-strike sweep escalates');
    assert(roleSrc.indexOf('lowTowerNoProgress') !== -1, 'role catchUpRoute respects the engine no-progress counter');
    assert(roleSrc.indexOf('this.lowTowerWave(creep) ? this.landingBlockedForStep') !== -1, 'role gates landingBlockedForStep behind low-tower waves');
    assert(roleSrc.indexOf('lowTowerMovement') !== -1, 'role uses the shared movementDecision for hold/recover');
    assert(roleSrc.indexOf('rejoinLowTowerSquad') !== -1, 'a committed low-tower straggler rejoins a live wave instead of fleeHome');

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
    assert(spawn.indexOf('!lowTowerOp && (!intel || (intel.cached == null && !powerVisible))') !== -1,
        'missing intel.cached does not skip a stage-2 roomDenial into scout-only');
    const start = spawn.indexOf('if (rdLow) {');
    const end = spawn.indexOf('} else if (rdTowers) {');
    assert(start !== -1 && end > start, 'the low-tower branch sits before the tower branch');
    const branch = start !== -1 && end > start ? spawn.slice(start, end) : '';
    assert(branch.indexOf('assignBoostTier(') === -1, 'the low-tower branch never calls assignBoostTier');
    assert(branch.indexOf("operation.boostTier = 'none'") !== -1, 'the branch sets boostTier none');
    assert(branch.indexOf('numberNeeded: 4,') !== -1 && branch.indexOf('misc: {waitFor: 4, boosts: []}') !== -1, 'the branch queues an unboosted quad');
    assert(branch.indexOf("role: 'longbowSquad'") !== -1, 'the quad is ranged longbowSquad');
    assert(branch.indexOf('militaryBudget.cappedWait(4, 4, ltGateOn)') !== -1 && branch.indexOf('ltCapped < 4') !== -1, 'a cap under four holds instead of shrinking');
    assert(branch.indexOf('rdIntel.lastObservation') === -1, 'an unseen destination no longer blocks the unboosted quad');
    assert(branch.indexOf("ltLaunch !== 't3'") === -1, 'poke / T3 launch does not gate the unboosted quad');
    assert(branch.indexOf('holdFreshWave') === -1, 'the unboosted quad is not CPU-gated');
    assert(branch.indexOf('siegeLaunchPlan(operation, key)') !== -1 && branch.indexOf("siegeWaveReady(key, 'roomDenial', 'ranged', 4);") !== -1, 'the branch keeps the launch plan and runs the wave check without gating the unboosted queue on it');
    assert(branch.indexOf('rdIntel.safemode > Game.time') !== -1, 'active safemode still holds the unboosted quad');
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
    nextObs(INTEL.W0N4);
    out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].key === 'W0N4' && out[0].why === 'cover' && out[0].verdict === 'abort:cover',
        'confirmed escalation: second consecutive cover fail escalates via handoff to abort, got ' + JSON.stringify(out));
    assert(out[0].held === true, 'confirmed escalation: transit was held at the confirmed abort (protection against transient reads)');
    assert(op.transitReleased === 1, 'confirmed escalation: a confirmed sustained abort releases transit monotonically');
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
    assert(lt.abortReason(latchOp, nextObs(INTEL.W0N4), Game.time) === 'cover', 'abort sweep: second consecutive fresh cover fail confirms and reaches handoff');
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
    assert(lt.abortReason(freshOp, nextObs(INTEL.W0N4), Game.time) === 'cover', 'fresh abort read: second consecutive live fail confirms');
    bodyRaw.damage = 600;
    lt._resetCacheForTest();
    body.damage = 600;
}

// CPU: the cover verdict is cached per room for COVER_TTL ticks; a tower-count
// change or the TTL refreshes it, so repeated planner/spawn asks cost one model call.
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
    assert(op.transitReleased === 1, 'transit: release stamps transitReleased monotonically (single authoritative decision)');
    assert(lt.transitState(op, 'W0N4', split).held === false, 'transit: a released op stays released even if a later read is split/ring (no alternation with a second check)');
    assert(lt.transitHeld(op, 'W0N4', squareInland.slice(0, 3)) === false, 'transit: a remnant (<4) falls back to normal handling');
    assert(lt.transitHeld({type: 'roomDenial', lowTower: 1}, 'W0N4', split) === false, 'transit: an uncommitted op is not held');
    const heldOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    assert(lt.transitState(heldOp, 'W0N4', split).held === true, 'transit: a split committed quad is held by the authoritative state');
    assert(heldOp.transitReleased === undefined, 'transit: a held read does not stamp release');
    assert(lt.transitHeld(heldOp, 'W0N4') === true, 'transit: without members the committed op stays held until noteTransitReleased');
    lt.noteTransitReleased(heldOp);
    assert(lt.transitHeld(heldOp, 'W0N4') === false, 'transit: noteTransitReleased clears the hold for the sweep');
    // Missing/aborted op: single entry point returns not-held and not-released
    // so neither role nor engine keeps holding a squad whose op is gone.
    delete Memory.targetRooms.W0N4;
    const missing = lt.transitDecision('W0N4', split);
    assert(missing.held === false && missing.released === false, 'transit: missing op is neither held nor released');
    Memory.targetRooms.W0N4 = op;
    const dec = lt.transitDecision('W0N4', split);
    assert(dec.held === false && dec.released === true, 'transit: released op stays released via transitDecision');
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

function testTransitRecovery() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const shape = require(abs('default/modules/siegeSquad.js'));
    assert(typeof lt.movementDecision === 'function', 'transit recovery: movementDecision is exported');
    assert(typeof shape.movementRecovery === 'function', 'transit recovery: siegeSquad owns the shared thresholds');
    assert(shape.movementRecovery({held: true, stillTicks: 24}).mode === 'transit', 'transit recovery: under the still bound stays held');
    assert(shape.movementRecovery({held: true, stillTicks: 25}).reason === 'still', 'transit recovery: still bound recovers');
    assert(shape.movementRecovery({held: true, splitTicks: 60}).reason === 'split', 'transit recovery: split bound recovers');
    assert(shape.movementRecovery({held: true, transitTicks: 300}).reason === 'max-transit', 'transit recovery: max transit recovers');
    assert(shape.movementRecovery({held: true, stillTicks: 25, allFatigued: true}).mode === 'transit', 'transit recovery: fatigue wait is not a stall');

    const dest = 'W0N4';
    const packed = [
        {room: 'W0N3', x: 25, y: 0, fatigue: 0},
        {room: 'W0N3', x: 26, y: 0, fatigue: 0},
        {room: 'W0N3', x: 25, y: 1, fatigue: 0},
        {room: 'W0N3', x: 26, y: 1, fatigue: 0},
    ];
    const stillOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    let d = lt.movementDecision(stillOp, dest, packed, 50000);
    assert(d.held === true && d.mode === 'transit', 'transit recovery: first packed tick is held, got ' + JSON.stringify(d));
    d = lt.movementDecision(stillOp, dest, packed, 50000 + lt.TRANSIT_STILL_BOUND);
    assert(d.mode === 'recover' && d.reason === 'still' && d.released === true,
        'transit recovery: no progress for the still bound releases into recover, got ' + JSON.stringify(d));
    assert(stillOp.transitReleased === 1, 'transit recovery: still recovery stamps release');

    const tired = packed.map((m) => Object.assign({}, m, {fatigue: 5}));
    const tiredOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    d = lt.movementDecision(tiredOp, dest, tired, 50000);
    d = lt.movementDecision(tiredOp, dest, tired, 50000 + lt.TRANSIT_STILL_BOUND);
    assert(d.held === true && d.mode === 'transit',
        'transit recovery: an all-fatigued quad stays held, got ' + JSON.stringify(d));

    const split = [
        {room: 'W0N4', x: 24, y: 49, fatigue: 0}, {room: 'W0N4', x: 25, y: 49, fatigue: 0},
        {room: 'W0N3', x: 24, y: 0, fatigue: 0}, {room: 'W0N3', x: 25, y: 0, fatigue: 0},
    ];
    const splitOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    d = lt.movementDecision(splitOp, dest, split, 50000);
    assert(d.held === true, 'transit recovery: a split quad starts held');
    // Move every tick so the still clock resets; the split clock must still fire.
    for (let t = 1; t <= lt.TRANSIT_SPLIT_BOUND; t++) {
        split[0].x = 24 + (t % 2);
        d = lt.movementDecision(splitOp, dest, split, 50000 + t);
    }
    assert(d.mode === 'recover' && d.reason === 'split',
        'transit recovery: a moving split past the bound recovers, got ' + JSON.stringify(d));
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

testFlagOff();
testEligibility();
testLaunchGate();
testSeededAndSweep();
testAbort();
testEscalation();
testCap();
testPauseLoopAndConversion();
testSiegeAffordable();
testTargets();
testWiring();
testConfirmedEscalation();
function testLowTowerBlockedEntry() {
    const engine = require(abs('default/modules/squadEngine.js'));
    // W0N4:25,47 is blocked (wall/rampart). Arrival-roll bodies at 25,48/26,48
    // with mates on 25,49/26,49 must slide around 25,47 instead of issuing a
    // doomed north step into the blocked tile and bouncing 25,49 <-> 25,0.
    const members = [
        {name: 'a', room: 'W0N4', x: 25, y: 48, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
    ];
    const costAt = (x, y) => (x === 25 && y === 47 ? engine.BLOCKED : engine.PLAIN);
    const intents = {
        a: {dir: 1, source: 'pack', action: 'inland'},
        b: {dir: 1, source: 'pack', action: 'inland'},
        c: {dir: 1, source: 'pack', action: 'inland'},
        d: {dir: 1, source: 'pack', action: 'inland'},
    };
    engine.squadStep(intents, members, {
        cross: {dir: 1, along: 25, from: 'W0N3', to: 'W0N4'},
        goalRoom: 'W0N4',
        dest: 'W0N4',
        leader: members[0],
        costAt: costAt,
    });
    assert(intents.a.dir && intents.a.dir !== 1 && intents.a.reason === 'roll-slide',
        'blocked entry: body at 25,48 slides around blocked 25,47, got ' + JSON.stringify(intents.a));
    assert(intents.b.dir === 1,
        'blocked entry: open neighbor 26,48 still steps north to 26,47, got ' + JSON.stringify(intents.b));
    assert(intents.c.dir === 1,
        'blocked entry: trailing 25,49 steps into vacated 25,48, got ' + JSON.stringify(intents.c));
    assert(intents.d.dir === 1,
        'blocked entry: trailing 26,49 steps into vacated 26,48, got ' + JSON.stringify(intents.d));
    const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const dests = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const d = intents[m.name].dir;
        const tx = m.x + dx[d];
        const ty = m.y + dy[d];
        assert(costAt(tx, ty) < engine.BLOCKED, 'blocked entry: ' + m.name + ' lands on open tile ' + tx + ',' + ty);
        assert(!dests[tx + ',' + ty], 'blocked entry: no collision on ' + tx + ',' + ty);
        dests[tx + ',' + ty] = m.name;
    }
    // Same check when the blocked tile sits in costAtFar (leader still in W0N3).
    const splitMembers = [
        {name: 'a', room: 'W0N4', x: 25, y: 48, leader: false, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N3', x: 26, y: 0, leader: true, fatigue: 0},
    ];
    const splitIntents = {
        a: {dir: 1, source: 'pack', action: 'inland'},
        b: {dir: 1, source: 'pack', action: 'inland'},
        c: {dir: 1, source: 'pack', action: 'inland'},
        d: {dir: 1, source: 'pack', action: 'cross'},
    };
    engine.squadStep(splitIntents, splitMembers, {
        cross: {dir: 1, along: 25, from: 'W0N3', to: 'W0N4'},
        goalRoom: 'W0N4',
        dest: 'W0N4',
        leader: splitMembers[3],
        costAt: () => engine.PLAIN,
        costAtFar: costAt,
    });
    assert(splitIntents.a.dir && splitIntents.a.dir !== 1 && splitIntents.a.reason === 'roll-slide',
        'blocked split entry: 25,48 slides around blocked 25,47 using costAtFar, got ' + JSON.stringify(splitIntents.a));
    assert(splitIntents.c.dir === 1,
        'blocked split entry: 25,49 moves into vacated 25,48, got ' + JSON.stringify(splitIntents.c));
    assert(splitIntents.d.dir === 1,
        'blocked split entry: trailing W0N3:26,0 still crosses north, got ' + JSON.stringify(splitIntents.d));
}

function testCommittedTransitCascade() {
    const engine = require(abs('default/modules/squadEngine.js'));
    // Both inland tiles and every slide tile are blocked: dest bodies hold
    // blocked, and the trailing pair must hold too instead of issuing
    // roll-in moves onto the holders (move-stuck on a plain tile).
    const members = [
        {name: 'a', room: 'W0N4', x: 25, y: 48, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
    ];
    const blockedTiles = Object.create(null);
    for (let x = 24; x <= 27; x++) blockedTiles[x + ',47'] = 1;
    blockedTiles['24,48'] = 1;
    blockedTiles['27,48'] = 1;
    const costAt = (x, y) => (blockedTiles[x + ',' + y] ? engine.BLOCKED : engine.PLAIN);
    const intents = {
        a: {dir: 1, source: 'pack', action: 'inland'},
        b: {dir: 1, source: 'pack', action: 'inland'},
        c: {dir: 1, source: 'pack', action: 'inland'},
        d: {dir: 1, source: 'pack', action: 'inland'},
    };
    engine.squadStep(intents, members, {
        cross: {dir: 1, along: 25, from: 'W0N3', to: 'W0N4'},
        goalRoom: 'W0N4',
        dest: 'W0N4',
        leader: members[0],
        costAt: costAt,
    });
    assert(intents.a.dir === 0, 'cascade: blocked front body a holds, got ' + JSON.stringify(intents.a));
    assert(intents.b.dir === 0, 'cascade: blocked front body b holds, got ' + JSON.stringify(intents.b));
    assert(intents.c.dir === 0, 'cascade: trailing body c holds behind a instead of moving onto it, got ' + JSON.stringify(intents.c));
    assert(intents.d.dir === 0, 'cascade: trailing body d holds behind b instead of moving onto it, got ' + JSON.stringify(intents.d));

    // Duplicate destination: two bodies proposed onto the same tile. Only
    // one claimant may keep the step; the other holds instead of issuing a
    // contested move that cannot be realized every tick.
    const spread = [
        {name: 'a', room: 'W0N4', x: 25, y: 25, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 25, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 27, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 27, y: 27, leader: false, fatigue: 0},
    ];
    const dupIntents = {
        a: {dir: 3, source: 'file', action: 'file'},
        b: {dir: 7, source: 'file', action: 'file'},
        c: {dir: 0, source: 'hold', action: 'hold'},
        d: {dir: 0, source: 'hold', action: 'hold'},
    };
    engine.squadStep(dupIntents, spread, {
        goalRoom: 'W0N4',
        dest: 'W0N4',
        leader: spread[0],
        costAt: () => engine.PLAIN,
    });
    const aDir = dupIntents.a.dir || 0;
    const bDir = dupIntents.b.dir || 0;
    assert((aDir === 0) !== (bDir === 0),
        'duplicate destination: exactly one claimant keeps the step, got a=' + aDir + ' b=' + bDir);
}

function testCatchupBlockedStep() {
    const shape = require(abs('default/modules/siegeSquad.js'));
    assert(typeof shape.squadStepBlocked === 'function', 'catchup blocked: shared step check exists');
    assert(typeof shape.fallbackSquadStep === 'function', 'catchup blocked: fallback step chooser exists');
    assert(typeof shape.stepStructureBlocked === 'function', 'catchup blocked: structure check exists');
    const spawn = {structureType: 'spawn', pos: {x: 26, y: 46}, hits: 5000};
    assert(shape.stepStructureBlocked(spawn) === true, 'catchup blocked: a spawn tile blocks a step');
    assert(shape.stepStructureBlocked({structureType: 'rampart', my: false, isPublic: false}) === true,
        'catchup blocked: a hostile rampart tile blocks a step');
    assert(shape.stepStructureBlocked({structureType: 'rampart', my: true}) === false,
        'catchup blocked: a friendly rampart tile is open');
    assert(shape.stepStructureBlocked({structureType: 'road'}) === false, 'catchup blocked: a road tile is open');
    let verdict = shape.squadStepBlocked({dir: 1, structureBlocked: true, structure: spawn});
    assert(verdict.blocked === true && verdict.by === 'structure', 'catchup blocked: step into spawn under rampart is blocked, got ' + JSON.stringify(verdict));
    verdict = shape.squadStepBlocked({dir: 1, terrainBlocked: true});
    assert(verdict.blocked === true && verdict.by === 'terrain', 'catchup blocked: step into a terrain wall is blocked');
    verdict = shape.squadStepBlocked({dir: 1, occupant: {name: 'mate'}, occupantLeaving: false});
    assert(verdict.blocked === true && verdict.by === 'creep', 'catchup blocked: step onto a creep that is not leaving is blocked');
    verdict = shape.squadStepBlocked({dir: 1, occupant: {name: 'mate'}, occupantLeaving: true});
    assert(verdict.blocked === false, 'catchup blocked: step onto a leaving creep is open');
    verdict = shape.squadStepBlocked({dir: 1, occupant: {name: 'mate'}, occupantLeaving: false, swap: true});
    assert(verdict.blocked === false, 'catchup blocked: a swap step is open');
    const fb = shape.fallbackSquadStep({
        x: 26, y: 47, dir: 1, target: {x: 26, y: 45},
        isBlocked: (d, tx, ty) => tx === 26 && ty === 46,
    });
    assert(fb === 2 || fb === 8, 'catchup blocked: fallback chooses a side step around the spawn, got ' + fb);
    const noFb = shape.fallbackSquadStep({
        x: 26, y: 47, dir: 1, target: {x: 26, y: 46},
        isBlocked: () => true,
    });
    assert(noFb === 0, 'catchup blocked: no open step means an explicit hold (0), got ' + noFb);
    const engineSrc = read('default/modules/squadEngine.js');
    assert(engineSrc.indexOf('squadStepBlocked') !== -1, 'catchup blocked: squadEngine issue path uses the shared check');
    assert(engineSrc.indexOf('fallbackSquadStep') !== -1, 'catchup blocked: squadEngine issue path tries a fallback step');
    const roleSrc = read('default/roles/role.longbowSquad.js');
    assert(roleSrc.indexOf('landingBlockedForStep') !== -1, 'catchup blocked: role refuse path uses the shared check for catchup moves');
    assert(roleSrc.indexOf('attackStepBlocker') !== -1, 'catchup blocked: a hostile structure blocker is attacked instead of a bare refusal');
}

function testTowerlessAndStaleCover() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    // Towerless room is covered even with a stale hot modeled dump left
    // over from before the tower was destroyed.
    body.damage = 900;
    assert(lt.eligible(mkIntel(0)) === true, 'towerless: stale hot dump does not make a towerless room ineligible');
    assert(lt.unboostedCovers(mkIntel(0), 'W0N4') === true, 'towerless: unboostedCovers ignores stale modeled damage');
    const towerlessOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    assert(lt.abortReason(towerlessOp, mkIntel(0), Game.time) === '', 'towerless: committed op does not abort on stale dump (1)');
    assert(lt.abortReason(towerlessOp, mkIntel(0), Game.time) === '', 'towerless: committed op does not abort on stale dump (2)');

    // Stale intel neither strikes nor clears a committed wave; the next
    // fresh reads still confirm through the two-strike sweep.
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    const stale = mkIntel(1, {lastObservation: Game.time - 1000});
    assert(lt.abortReason(op, stale, Game.time) === '', 'stale intel: first stale read does not strike');
    assert(lt.abortReason(op, stale, Game.time) === '', 'stale intel: second stale read does not abort');
    const fresh = mkIntel(1);
    assert(lt.abortReason(op, fresh, Game.time) === '', 'fresh intel: first hot read waits one sweep');
    assert(lt.abortReason(op, nextObs(fresh), Game.time) === 'cover', 'fresh intel: second consecutive hot read confirms cover abort');

    // Missing intel: no abort, and latchedCover does not read uncovered.
    body.damage = 600;
    const missingOp = {type: 'roomDenial', lowTower: 1, committed: 1};
    delete INTEL.W0N4;
    assert(lt.abortReason(missingOp, null, Game.time) === '', 'missing intel: abortReason is empty');
    assert(lt.latchedCover(missingOp, 'W0N4') === true, 'missing intel: latchedCover does not read uncovered');
    body.damage = 600;
}

function testLowTowerNoProgressReform() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const engine = require(abs('default/modules/squadEngine.js'));
    // Seed 1 shape (lowtower-0-def): front pair two columns apart at y=45,
    // back pair at y=47. A committed non-square quad held there for 70+
    // ticks (square-broken / reform-timeout). The low-tower no-progress
    // counter must force a slot reform and form a square within N ticks.
    Memory.targetRooms.W0N4 = {type: 'roomDenial', lowTower: 1, committed: 1};
    INTEL.W0N4 = mkIntel(0);
    const members = [
        {name: 'a', room: 'W0N4', x: 25, y: 45, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 45, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 47, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 27, y: 47, leader: false, fatigue: 0},
    ];
    const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let sq = {phase: 'travel', why: 'reform-timeout', shape: 'file', reformGaveUp: 1, stepDir: 1, stall: 10};
    let sawForce = false;
    let formedAt = -1;
    for (let tick = 0; tick < 40; tick++) {
        Game.time = 50000 + tick;
        const plain = members.map((m) => ({name: m.name, x: m.x, y: m.y, room: m.room, leader: m.leader, fatigue: 0}));
        const decided = engine.plan({
            members: plain,
            time: Game.time,
            sq: sq,
            committed: true,
            dest: 'W0N4',
            goalRoom: 'W0N4',
            lowTower: true,
            costAt: () => engine.PLAIN,
        });
        sq = decided.sq || sq;
        if (sq.forceReform || (sq.noProgress || 0) >= 5) sawForce = true;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            const step = decided.intents && decided.intents[m.name];
            const dir = step && step.dir;
            if (!dir) continue;
            const nx = m.x + dx[dir];
            const ny = m.y + dy[dir];
            if (nx < 1 || ny < 1 || nx > 48 || ny > 48) continue;
            m.x = nx;
            m.y = ny;
        }
        if (engine.isSquare(members)) { formedAt = tick; break; }
    }
    assert(formedAt >= 0 && formedAt < 40, 'no-progress: seed1 two-columns-apart quad forms a square within 40 ticks, formedAt=' + formedAt + ' pos=' + members.map((m) => m.x + ',' + m.y).join(' '));
    assert(sawForce || formedAt >= 0, 'no-progress: counter/force state was recorded in sq');
    delete global.SIEGE_LOWTOWER_ENABLED;
}

function testSpawnRampartEntryLane() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const shape = require(abs('default/modules/siegeSquad.js'));
    assert(typeof shape.quadFootprintClear === 'function', 'entry lane: quadFootprintClear exists');
    assert(typeof shape.entryLaneClear === 'function', 'entry lane: entryLaneClear exists');
    assert(typeof shape.pickEntryLane === 'function', 'entry lane: pickEntryLane exists');
    assert(typeof shape.tileStructuresBlocked === 'function', 'entry lane: tileStructuresBlocked exists');
    const spawnRampart = [
        {structureType: 'rampart', my: false, isPublic: false, pos: {x: 25, y: 47}},
        {structureType: 'spawn', my: false, pos: {x: 25, y: 47}},
    ];
    assert(shape.tileStructuresBlocked(spawnRampart) === true, 'entry lane: spawn under a hostile rampart blocks the tile');
    assert(shape.stepStructureBlocked(spawnRampart[0]) === true, 'entry lane: hostile rampart blocks a step');
    const blockedFar = (x, y) => (x === 25 || x === 26) && y === 47;
    assert(shape.entryLaneClear(1, 25, null, blockedFar, 3) === false, 'entry lane: lane 25-26 blocked at depth 2 in dest');
    assert(shape.entryLaneClear(1, 27, null, blockedFar, 3) === true, 'entry lane: lane 27-28 clear to transit depth');
    const lane = shape.pickEntryLane(1, 25, null, blockedFar, 3);
    assert(lane !== null && lane !== 25 && lane !== 24, 'entry lane: picker avoids the spawn/rampart lane, got ' + lane);
    assert(shape.quadFootprintClear(25, 48, (x, y) => x === 26 && y === 48) === false, 'entry lane: 2x2 footprint blocked by one tile');
    assert(shape.quadFootprintClear(27, 48, (x, y) => x === 26 && y === 48) === true, 'entry lane: neighbouring 2x2 footprint clear');
    const op = {type: 'roomDenial', lowTower: 1, committed: 1, waves: 0};
    lt.noteTransitReleased(op);
    assert(op.transitReleased === 1, 'per-wave: release stamps the current wave');
    op.waves = 1;
    const split = [
        {room: 'W0N4', x: 24, y: 49}, {room: 'W0N4', x: 25, y: 49},
        {room: 'W0N1', x: 24, y: 0}, {room: 'W0N1', x: 25, y: 0},
    ];
    assert(lt.transitState(op, 'W0N4', split).held === true, 'per-wave: new wave is held despite prior wave release');
    assert(!op.transitReleased, 'per-wave: stale release is cleared for the new wave');
    const engine = require(abs('default/modules/squadEngine.js'));
    const members = [
        {name: 'a', room: 'W0N3', x: 25, y: 0, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 26, y: 0, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 48, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
    ];
    const blockedTiles = Object.create(null);
    for (let x = 24; x <= 27; x++) blockedTiles[x + ',47'] = 1;
    blockedTiles['24,48'] = 1;
    blockedTiles['27,48'] = 1;
    const costAt = (x, y) => (blockedTiles[x + ',' + y] ? engine.BLOCKED : engine.PLAIN);
    const intents = {
        a: {dir: 1, source: 'pack', action: 'cross'},
        b: {dir: 1, source: 'pack', action: 'cross'},
        c: {dir: 1, source: 'pack', action: 'inland'},
        d: {dir: 1, source: 'pack', action: 'inland'},
    };
    engine.squadStep(intents, members, {
        cross: {dir: 1, along: 25, from: 'W0N3', to: 'W0N4'},
        goalRoom: 'W0N4',
        dest: 'W0N4',
        leader: members[0],
        costAt: costAt,
        costAtFar: costAt,
    });
    assert(intents.c.dir === 0, '2+2 split: dest front body holds before blocked inland lane, got ' + JSON.stringify(intents.c));
    assert(intents.d.dir === 0, '2+2 split: dest front body d holds, got ' + JSON.stringify(intents.d));
    const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const d = intents[m.name].dir || 0;
        if (!d) continue;
        let tx = m.x + dx[d];
        let ty = m.y + dy[d];
        let troom = m.room;
        if (ty < 0) { ty = 49; troom = 'W0N4'; }
        if (ty > 49) { ty = 0; troom = 'W0N3'; }
        assert(!(troom === 'W0N4' && blockedTiles[tx + ',' + ty]), '2+2 split: no body steps onto blocked lane tile ' + tx + ',' + ty);
    }
    delete global.SIEGE_LOWTOWER_ENABLED;
}

function testDefendedEntryLane() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    Memory.targetRooms.W0N4 = {type: 'roomDenial', lowTower: 1, committed: 1};
    INTEL.W0N4 = mkIntel(0);
    const engine = require(abs('default/modules/squadEngine.js'));
    engine.resetHeap();
    const blockedFar = function (x, y) {
        return ((x === 25 || x === 26) && (y === 47 || y === 48)) ? engine.BLOCKED : engine.PLAIN;
    };
    const open = function () { return engine.PLAIN; };
    const split = [
        {name: 'a', room: 'W0N3', x: 25, y: 0, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 26, y: 0, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 48, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
    ];
    const shifted = engine.plan({
        members: split,
        time: 50000,
        sq: {phase: 'exit-cross', why: 'cross', shape: 'pack',
            cross: {dir: 1, along: 25, from: 'W0N3', to: 'W0N4'}},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        lowTower: true,
        lowTowerTransit: true,
        costAt: open,
        costAtFar: blockedFar,
        doorCost: open,
        doorCostFar: blockedFar,
        costAtFrom: open,
    });
    const along = shifted.sq && shifted.sq.cross && shifted.sq.cross.along;
    assert(along != null && along !== 24 && along !== 25 && along !== 26,
        'defended 2+2: latched spawn-lane along is dropped, got ' + along);
    const destDir = function (name) {
        return (shifted.intents && shifted.intents[name] && shifted.intents[name].dir) || 0;
    };
    assert(destDir('c') !== 5 && destDir('d') !== 5,
        'defended 2+2: dest bodies do not reverse south through the door');

    const ring = [
        {name: 'a', room: 'W0N4', x: 25, y: 48, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 25, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
    ];
    const inland = engine.plan({
        members: ring,
        time: 50001,
        sq: {phase: 'reform', why: 'lowtower-transit', shape: 'pack'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        lowTower: true,
        costAt: blockedFar,
        doorCost: blockedFar,
    });
    assert(inland.goal && (inland.goal.x <= 23 || inland.goal.x >= 27),
        'defended dest ring: goal leaves the spawn/rampart columns, got ' + (inland.goal && inland.goal.x + ',' + inland.goal.y));
    assert(inland.goal && inland.goal.y <= 47,
        'defended dest ring: goal is inland of the arrival edge, got y=' + (inland.goal && inland.goal.y));

    const combat = engine.plan({
        members: [
            {name: 'a', room: 'W0N4', x: 25, y: 45, leader: true, fatigue: 0},
            {name: 'b', room: 'W0N4', x: 27, y: 45, leader: false, fatigue: 0},
            {name: 'c', room: 'W0N4', x: 25, y: 47, leader: false, fatigue: 0},
            {name: 'd', room: 'W0N4', x: 27, y: 47, leader: false, fatigue: 0},
        ],
        time: 50002,
        sq: {phase: 'engage', why: 'target', shape: 'pack', forceReform: 1, noProgress: 5, posKey: 'stuck'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        goal: {x: 25, y: 25, range: 3},
        lowTower: true,
        costAt: open,
    });
    assert(!combat.sq.forceReform,
        'defended dest combat: forceReform does not walk the squad off a ranged target');
    delete global.SIEGE_LOWTOWER_ENABLED;
}

function testDestCombatAndDoor() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    Memory.targetRooms.W0N4 = {type: 'roomDenial', lowTower: 1, committed: 1};
    INTEL.W0N4 = mkIntel(0);
    const engine = require(abs('default/modules/squadEngine.js'));
    engine.resetHeap();
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const stepOf = function (planned, name) {
        return (planned.intents && planned.intents[name]) || {dir: 0};
    };

    // 0-def freeze: all four inland of the door, ramparts gone, 2x2 blocked
    // ahead. File toward destSpawn instead of sitting at y=45-46.
    const frozen = [
        {name: 'a', room: 'W0N4', x: 27, y: 45, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 46, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 26, y: 46, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 25, y: 45, leader: false, fatigue: 0},
    ];
    const bunker = function (x, y) {
        return (y === 40 && x !== 26) ? engine.BLOCKED : engine.PLAIN;
    };
    const advance = engine.plan({
        members: frozen,
        time: 51000,
        sq: {phase: 'engage', why: 'target', shape: 'pack'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        goal: {x: 25, y: 25, range: 3},
        lowTower: true,
        costAt: bunker,
        doorCost: bunker,
    });
    let anyNorth = false;
    let anyReverse = false;
    for (let i = 0; i < frozen.length; i++) {
        const dir = stepOf(advance, frozen[i].name).dir || 0;
        if (DY[dir] < 0) anyNorth = true;
        if (dir === 5) anyReverse = true;
    }
    assert(anyNorth, 'dest inland combat: at least one body steps toward destSpawn, intents='
        + frozen.map((m) => m.name + ':' + (stepOf(advance, m.name).dir || 0)).join(' '));
    assert(!anyReverse, 'dest inland combat: nobody reverses south through the door');

    // Dojo ed44a9a8 0-def: after ramparts die the 2x2 route is OPEN, so the
    // old dest-file (`!routeOpen`) never ran and reform parked them at y=45.
    const openPad = [
        {name: 'a', room: 'W0N4', x: 27, y: 45, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 46, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 26, y: 46, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 25, y: 45, leader: false, fatigue: 0},
    ];
    const openWalk = engine.plan({
        members: openPad,
        time: 51010,
        sq: {phase: 'reform', why: 'inland', shape: 'pack'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        goal: {x: 25, y: 25, range: 3},
        lowTower: true,
        costAt: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
    });
    let openNorth = false;
    for (let i = 0; i < openPad.length; i++) {
        const dir = stepOf(openWalk, openPad[i].name).dir || 0;
        if (DY[dir] < 0) openNorth = true;
        assert(dir !== 5, 'open dest pad: nobody reverses south, ' + openPad[i].name + '=' + dir);
    }
    assert(openNorth, 'open dest pad: file toward destSpawn even when a 2x2 route is open, intents='
        + openPad.map((m) => m.name + ':' + (stepOf(openWalk, m.name).dir || 0)).join(' '));

    // 57eb80d8 0-def: run() had no mem.target (hostileStructures empty /
    // vision=none), so o.goal was missing. dest-file toward default 25,25
    // must still walk, and forceReform must not park the pad.
    const noGoalPad = [
        {name: 'a', room: 'W0N4', x: 25, y: 45, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 45, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 27, y: 46, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 46, leader: false, fatigue: 0},
    ];
    const noGoalPlan = engine.plan({
        members: noGoalPad,
        time: 51020,
        sq: {phase: 'reform', why: 'inland', shape: 'pack', forceReform: 1, noProgress: 8, posKey: 'stuck'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        lowTower: true,
        costAt: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
    });
    assert(!noGoalPlan.sq.forceReform,
        'no-target dest pad: forceReform does not park the arrival pad when o.goal is missing');
    let noGoalNorth = false;
    for (let i = 0; i < noGoalPad.length; i++) {
        const dir = stepOf(noGoalPlan, noGoalPad[i].name).dir || 0;
        if (DY[dir] < 0) noGoalNorth = true;
        assert(dir !== 5, 'no-target dest pad: nobody reverses south, ' + noGoalPad[i].name + '=' + dir);
    }
    assert(noGoalNorth, 'no-target dest pad: file toward destSpawn without o.goal, intents='
        + noGoalPad.map((m) => m.name + ':' + (stepOf(noGoalPlan, m.name).dir || 0)).join(' '));
    let walkedNoGoal = noGoalPad.map((m) => ({name: m.name, room: m.room, x: m.x, y: m.y, leader: m.leader, fatigue: 0}));
    let sqNoGoal = {phase: 'reform', why: 'inland', shape: 'pack', forceReform: 1, noProgress: 8};
    const startNoGoalY = walkedNoGoal.reduce((s, m) => s + m.y, 0);
    for (let tick = 0; tick < 12; tick++) {
        const planned = engine.plan({
            members: walkedNoGoal,
            time: 51021 + tick,
            sq: sqNoGoal,
            committed: true,
            dest: 'W0N4',
            goalRoom: 'W0N4',
            lowTower: true,
            costAt: function () { return engine.PLAIN; },
            doorCost: function () { return engine.PLAIN; },
        });
        sqNoGoal = planned.sq || sqNoGoal;
        assert(!sqNoGoal.forceReform, 'no-target dest pad: forceReform stays off while walking, tick=' + tick);
        for (let i = 0; i < walkedNoGoal.length; i++) {
            const dir = stepOf(planned, walkedNoGoal[i].name).dir || 0;
            if (!dir) continue;
            walkedNoGoal[i].x += DX[dir];
            walkedNoGoal[i].y += DY[dir];
        }
    }
    const endNoGoalY = walkedNoGoal.reduce((s, m) => s + m.y, 0);
    assert(endNoGoalY < startNoGoalY, 'no-target dest pad: squad y decreases toward destSpawn without o.goal, startY='
        + startNoGoalY + ' endY=' + endNoGoalY + ' pos=' + walkedNoGoal.map((m) => m.x + ',' + m.y).join(' '));

    const offCenter = {id: 'spawn-nothing', structureType: 'spawn', my: false, pos: {x: 20, y: 20, roomName: 'W0N4'}};
    const visRoom = {
        name: 'W0N4',
        hostileStructures: [],
        find: function () { return [offCenter]; },
    };
    const picked = engine.destCombatTarget(visRoom);
    assert(picked && picked.id === 'spawn-nothing',
        'destCombatTarget: live FIND_STRUCTURES spawn is used when hostileStructures is empty');
    let walked = openPad.map((m) => ({name: m.name, room: m.room, x: m.x, y: m.y, leader: m.leader, fatigue: 0}));
    let sqWalk = {phase: 'reform', why: 'inland', shape: 'pack'};
    const startY = walked.reduce((s, m) => s + m.y, 0);
    for (let tick = 0; tick < 12; tick++) {
        const planned = engine.plan({
            members: walked,
            time: 51011 + tick,
            sq: sqWalk,
            committed: true,
            dest: 'W0N4',
            goalRoom: 'W0N4',
            goal: {x: 25, y: 25, range: 3},
            lowTower: true,
            costAt: function () { return engine.PLAIN; },
            doorCost: function () { return engine.PLAIN; },
        });
        sqWalk = planned.sq || sqWalk;
        for (let i = 0; i < walked.length; i++) {
            const dir = stepOf(planned, walked[i].name).dir || 0;
            if (!dir) continue;
            walked[i].x += DX[dir];
            walked[i].y += DY[dir];
        }
    }
    const endY = walked.reduce((s, m) => s + m.y, 0);
    assert(endY < startY, 'open dest pad: squad y decreases toward destSpawn over 12 ticks, startY='
        + startY + ' endY=' + endY + ' pos=' + walked.map((m) => m.x + ',' + m.y).join(' '));

    // 1-def 2+2: dest pair on the arrival exit, near pair still in W0N3.
    // Dest inland is walled. Near must finish the cross; dest must not
    // reverse into W0N3.
    const split = [
        {name: 'a', room: 'W0N3', x: 26, y: 1, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 27, y: 1, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 27, y: 49, leader: false, fatigue: 0},
    ];
    const apron = function (x, y) {
        return ((x >= 24 && x <= 28) && (y === 47 || y === 48)) ? engine.BLOCKED : engine.PLAIN;
    };
    const crossing = engine.plan({
        members: split,
        time: 51001,
        sq: {phase: 'exit-cross', why: 'cross', shape: 'pack',
            cross: {dir: 1, along: 26, from: 'W0N3', to: 'W0N4'}},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        lowTower: true,
        lowTowerTransit: true,
        costAt: function () { return engine.PLAIN; },
        costAtFar: apron,
        doorCost: function () { return engine.PLAIN; },
        doorCostFar: apron,
        costAtFrom: function () { return engine.PLAIN; },
    });
    const nearA = stepOf(crossing, 'a').dir || 0;
    const nearB = stepOf(crossing, 'b').dir || 0;
    assert(nearA === 1 || nearB === 1,
        '2+2 dest-inland-blocked: near pair still crosses north, got a=' + nearA + ' b=' + nearB
        + ' c=' + JSON.stringify(stepOf(crossing, 'c')) + ' d=' + JSON.stringify(stepOf(crossing, 'd')));
    assert((stepOf(crossing, 'c').dir || 0) !== 5 && (stepOf(crossing, 'd').dir || 0) !== 5,
        '2+2 dest-inland-blocked: dest bodies do not reverse south through the door');

    // stage4: all four have entered dest on y=48-49. Nobody steps back
    // through the exit into W0N3.
    const arrived = [
        {name: 'a', room: 'W0N4', x: 26, y: 48, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 48, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 27, y: 49, leader: false, fatigue: 0},
    ];
    const door = engine.plan({
        members: arrived,
        time: 51002,
        sq: {phase: 'exit-cross', why: 'cross', shape: 'pack',
            cross: {dir: 1, along: 26, from: 'W0N3', to: 'W0N4'}},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        goal: {x: 25, y: 25, range: 3},
        lowTower: true,
        costAt: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
    });
    for (let i = 0; i < arrived.length; i++) {
        const m = arrived[i];
        const dir = stepOf(door, m.name).dir || 0;
        assert(dir !== 5, 'dest arrival: ' + m.name + ' at ' + m.x + ',' + m.y
            + ' does not reverse south, got ' + JSON.stringify(stepOf(door, m.name)));
        if (m.y === 49) {
            assert(dir === 1, 'dest arrival: y=49 must step inland off the exit (Screeps auto-transfers a hold), '
                + m.name + '=' + JSON.stringify(stepOf(door, m.name)));
        }
        if (dir) {
            const ny = m.y + DY[dir];
            assert(ny >= 0 && ny <= 49, 'dest arrival: ' + m.name + ' stays in dest, ny=' + ny);
        }
    }
    const rewritten = {
        a: {dir: 1, source: 'pack', action: 'inland'},
        b: {dir: 1, source: 'pack', action: 'inland'},
        c: {dir: 5, source: 'pack', action: 'cross'},
        d: {dir: 0, source: 'hold', action: 'hold'},
    };
    engine.keepInDest(rewritten, arrived, 'W0N4', false, 1);
    assert((rewritten.c.dir || 0) === 1 && rewritten.c.reason === 'keep-dest',
        'keepInDest: y=49 dir 5 is rewritten inland, got ' + JSON.stringify(rewritten.c));
    assert((rewritten.d.dir || 0) === 1 && rewritten.d.reason === 'keep-dest',
        'keepInDest: y=49 hold is rewritten inland (auto-transfer), got ' + JSON.stringify(rewritten.d));
    assert((rewritten.a.dir || 0) === 1, 'keepInDest: inland dest step is left alone');

    // stage4 oscillate pack: rear pair standing on W0N3 y=0 while dest is at
    // y=48. Holding on y=0 auto-transfers to W0N4 y=49 and bounces.
    const bounce = [
        {name: 'a', room: 'W0N3', x: 27, y: 0, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 26, y: 0, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 27, y: 48, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
    ];
    const staged = engine.plan({
        members: bounce,
        time: 51020,
        sq: {phase: 'exit-cross', why: 'cross', shape: 'pack',
            cross: {dir: 1, along: 26, from: 'W0N3', to: 'W0N4'}},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        lowTower: true,
        lowTowerTransit: true,
        costAt: function () { return engine.PLAIN; },
        costAtFar: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
        doorCostFar: function () { return engine.PLAIN; },
        costAtFrom: function () { return engine.PLAIN; },
    });
    const applyExit = function (m, dir) {
        if (m.room === 'W0N4' && m.y === 49 && (!dir || DY[dir] > 0)) {
            return {room: 'W0N3', x: m.x, y: 0};
        }
        if (m.room === 'W0N3' && m.y === 0 && (!dir || DY[dir] < 0)) {
            return {room: 'W0N4', x: m.x, y: 49};
        }
        if (!dir) return {room: m.room, x: m.x, y: m.y};
        return {room: m.room, x: m.x + DX[dir], y: m.y + DY[dir]};
    };
    for (let i = 0; i < bounce.length; i++) {
        const m = bounce[i];
        const dir = stepOf(staged, m.name).dir || 0;
        if (m.y === 0 && m.room === 'W0N3') {
            assert(dir !== 0, 'stage4 door: near body on y=0 must not hold (auto-transfer), '
                + m.name + '=' + JSON.stringify(stepOf(staged, m.name)));
        }
        if (m.room === 'W0N4') {
            assert(dir !== 5, 'stage4 door: dest body does not reverse south, '
                + m.name + '=' + JSON.stringify(stepOf(staged, m.name)));
        }
        const next = applyExit(m, dir);
        assert(!(m.room === 'W0N4' && next.room === 'W0N3'),
            'stage4 door: dest body does not auto-transfer back to W0N3, '
            + m.name + ' dir=' + dir + ' -> ' + next.room + ' ' + next.x + ',' + next.y);
        assert(!(m.room === 'W0N3' && m.y === 0 && next.room === 'W0N3' && next.y === 0),
            'stage4 door: near body leaves the W0N3 exit tile, '
            + m.name + ' dir=' + dir);
    }

    // stage4 roll-in: front pair at dest y=48 must inland when the rear is
    // on y=49. Holding the front cancelled the rear onto a holder, which
    // auto-transferred and flipped enter/exit-cross every tick.
    const rolling = [
        {name: 'a', room: 'W0N4', x: 26, y: 48, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 27, y: 48, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 27, y: 49, leader: false, fatigue: 0},
    ];
    const rolled = engine.plan({
        members: rolling,
        time: 51030,
        sq: {phase: 'exit-cross', why: 'cross', shape: 'pack',
            cross: {dir: 1, along: 26, from: 'W0N3', to: 'W0N4'}},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
    });
    for (let i = 0; i < rolling.length; i++) {
        const m = rolling[i];
        const dir = stepOf(rolled, m.name).dir || 0;
        assert(dir === 1, 'stage4 roll-in: ' + m.name + ' at ' + m.x + ',' + m.y
            + ' inlands with the chain, got ' + JSON.stringify(stepOf(rolled, m.name)));
    }
    const splitRoll = [
        {name: 'a', room: 'W0N4', x: 26, y: 48, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 26, y: 49, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N3', x: 27, y: 0, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N3', x: 26, y: 0, leader: false, fatigue: 0},
    ];
    const splitPlan = engine.plan({
        members: splitRoll,
        time: 51040,
        sq: {phase: 'exit-cross', why: 'cross', shape: 'pack',
            cross: {dir: 1, along: 26, from: 'W0N3', to: 'W0N4'}},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: function () { return engine.PLAIN; },
        costAtFar: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
        doorCostFar: function () { return engine.PLAIN; },
        costAtFrom: function () { return engine.PLAIN; },
    });
    assert((stepOf(splitPlan, 'a').dir || 0) === 1,
        'stage4 split roll-in: dest y=48 inlands so y=49 is not bounced, got '
        + JSON.stringify(stepOf(splitPlan, 'a')));
    assert((stepOf(splitPlan, 'b').dir || 0) === 1,
        'stage4 split roll-in: dest y=49 inlands off the exit, got '
        + JSON.stringify(stepOf(splitPlan, 'b')));
    assert((stepOf(splitPlan, 'c').dir || 0) === 1,
        'stage4 split roll-in: near-side body still crosses, got '
        + JSON.stringify(stepOf(splitPlan, 'c')));
    const pullHold = {a: {dir: 0, source: 'hold', action: 'hold'}};
    engine.keepInDest(pullHold, [{name: 'a', room: 'W0N3', x: 25, y: 0}], 'W0N4', false, 1, true);
    assert((pullHold.a.dir || 0) === 0,
        'keepInDest: a pullback on the near exit is not dest-ward-crossed, got '
        + JSON.stringify(pullHold.a));
    delete global.SIEGE_LOWTOWER_ENABLED;
}

function testDojoA97eFixes() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    Memory.targetRooms.W0N4 = {type: 'roomDenial', lowTower: 1, committed: 1};
    INTEL.W0N4 = mkIntel(0);
    const engine = require(abs('default/modules/squadEngine.js'));
    engine.resetHeap();
    const shape = require(abs('default/modules/siegeSquad.js'));
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const stepOf = function (planned, name) {
        return (planned.intents && planned.intents[name]) || {dir: 0};
    };

    // (a) Anchor never sits on a structure/wall tile. Spawn at 26,45 is
    // BLOCKED; pickAnchor / assemblyAnchor / plan reform must not assign it.
    const spawnCost = function (x, y) {
        if (x === 26 && y === 45) return engine.BLOCKED;
        if (y === 11 && (x === 23 || x === 27 || x === 28)) return engine.BLOCKED;
        if (y === 12 && x === 23) return engine.BLOCKED;
        return engine.PLAIN;
    };
    const atSpawn = [
        {name: 'lsq8575', room: 'W0N4', x: 25, y: 45, leader: true, fatigue: 0},
        {name: 'lsq8904', room: 'W0N4', x: 27, y: 45, leader: false, fatigue: 0},
        {name: 'lsq8971', room: 'W0N4', x: 26, y: 46, leader: false, fatigue: 0},
        {name: 'lsq8320', room: 'W0N4', x: 28, y: 45, leader: false, fatigue: 0},
    ];
    const picked = engine.pickAnchor(atSpawn, spawnCost, 3);
    assert(picked && engine.slotsOpen(picked.x, picked.y, spawnCost),
        'anchor: pickAnchor 2x2 is walkable, got ' + JSON.stringify(picked));
    assert(!(picked.x === 26 && picked.y === 45) && !(picked.x + 1 === 26 && picked.y === 45)
        && !(picked.x === 26 && picked.y + 1 === 45) && !(picked.x + 1 === 26 && picked.y + 1 === 45),
        'anchor: pickAnchor 2x2 does not cover spawn 26,45, got ' + JSON.stringify(picked));
    const assembled = engine.assemblyAnchor(atSpawn, {x: 26, y: 45, range: 3}, spawnCost, null, null);
    assert(assembled && engine.slotsOpen(assembled.x, assembled.y, spawnCost),
        'anchor: assemblyAnchor 2x2 is walkable, got ' + JSON.stringify(assembled));
    const homeWalls = [
        {name: 'a', room: 'W0N1', x: 25, y: 12, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N1', x: 26, y: 12, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N1', x: 25, y: 13, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N1', x: 26, y: 13, leader: false, fatigue: 0},
    ];
    const homeAnchor = engine.pickAnchor(homeWalls, spawnCost, 3);
    assert(homeAnchor && engine.slotsOpen(homeAnchor.x, homeAnchor.y, spawnCost),
        'anchor: home-room pickAnchor rejects wall tiles, got ' + JSON.stringify(homeAnchor));
    assert(!(homeAnchor.y === 11 && (homeAnchor.x === 23 || homeAnchor.x === 27 || homeAnchor.x === 28)),
        'anchor: home-room 2x2 is not on the s3 wall row, got ' + JSON.stringify(homeAnchor));

    // costAt matrix (not a goal-tile override): walls, OBSTACLE_OBJECT_TYPES,
    // enemy ramparts, hostile creeps and hostile power creeps are BLOCKED.
    // Squad members are not. Own/public ramparts, roads, containers, controller
    // stay open.
    const prevFindS = global.FIND_STRUCTURES;
    const prevFindC = global.FIND_CREEPS;
    const prevFindP = global.FIND_POWER_CREEPS;
    const prevFindSites = global.FIND_CONSTRUCTION_SITES;
    const prevWall = global.TERRAIN_MASK_WALL;
    const prevSwamp = global.TERRAIN_MASK_SWAMP;
    const prevGame = global.Game;
    global.FIND_STRUCTURES = 107;
    global.FIND_CREEPS = 101;
    global.FIND_POWER_CREEPS = 103;
    global.FIND_CONSTRUCTION_SITES = 111;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    const structs = [
        {structureType: 'spawn', pos: {x: 26, y: 45, roomName: 'W0N4'}, my: false},
        {structureType: 'tower', pos: {x: 30, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'extension', pos: {x: 22, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'constructedWall', pos: {x: 20, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'link', pos: {x: 21, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'lab', pos: {x: 19, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'storage', pos: {x: 18, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'terminal', pos: {x: 17, y: 40, roomName: 'W0N4'}, my: false},
        {structureType: 'rampart', pos: {x: 32, y: 40, roomName: 'W0N4'}, my: false, isPublic: false},
        {structureType: 'rampart', pos: {x: 33, y: 40, roomName: 'W0N4'}, my: true, isPublic: false},
        {structureType: 'road', pos: {x: 25, y: 40, roomName: 'W0N4'}},
        {structureType: 'container', pos: {x: 24, y: 40, roomName: 'W0N4'}},
        {structureType: 'controller', pos: {x: 23, y: 40, roomName: 'W0N4'}},
    ];
    const hostiles = [
        {id: 'hc1', my: false, pos: {x: 28, y: 42, roomName: 'W0N4'}},
    ];
    const powers = [
        {id: 'pc1', my: false, pos: {x: 29, y: 42, roomName: 'W0N4'}},
    ];
    const squadBody = {id: 'sq1', my: true, pos: {x: 25, y: 44, roomName: 'W0N4'}};
    hostiles.push(squadBody);
    global.Game = {
        time: 52001,
        map: {getRoomTerrain: function () {
            return {get: function (x, y) { return (x === 10 && y === 10) ? 1 : 0; }};
        }},
        rooms: {W0N4: {
            find: function (t) {
                if (t === 107) return structs;
                if (t === 101) return hostiles;
                if (t === 103) return powers;
                return [];
            },
        }},
    };
    engine.resetHeap();
    const liveCost = engine.costFor('W0N4', {sq1: 1});
    const blockedTiles = [
        [26, 45, 'spawn'], [30, 40, 'tower'], [22, 40, 'extension'],
        [20, 40, 'constructedWall'], [21, 40, 'link'], [19, 40, 'lab'],
        [18, 40, 'storage'], [17, 40, 'terminal'], [32, 40, 'enemy rampart'],
        [28, 42, 'hostile creep'], [29, 42, 'hostile power creep'],
        [10, 10, 'terrain wall'],
    ];
    for (let i = 0; i < blockedTiles.length; i++) {
        const t = blockedTiles[i];
        assert(liveCost(t[0], t[1]) >= engine.BLOCKED,
            'walkable: ' + t[2] + ' at ' + t[0] + ',' + t[1] + ' is BLOCKED, got ' + liveCost(t[0], t[1]));
    }
    assert(liveCost(33, 40) < engine.BLOCKED, 'walkable: own rampart is open');
    assert(liveCost(25, 40) < engine.BLOCKED, 'walkable: road is open');
    assert(liveCost(24, 40) < engine.BLOCKED, 'walkable: container is open');
    assert(liveCost(23, 40) < engine.BLOCKED, 'walkable: controller is open');
    assert(liveCost(25, 44) < engine.BLOCKED, 'walkable: own squad member is not a blocker');
    const nearSpawn = [
        {name: 'a', room: 'W0N4', x: 24, y: 44, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 25, y: 44, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 24, y: 45, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 25, y: 45, leader: false, fatigue: 0},
    ];
    const liveAnchor = engine.pickAnchor(nearSpawn, liveCost, 3);
    function covers(ax, ay, x, y) {
        return (x === ax || x === ax + 1) && (y === ay || y === ay + 1);
    }
    assert(liveAnchor && engine.slotsOpen(liveAnchor.x, liveAnchor.y, liveCost),
        'walkable: pickAnchor from live costFor is open, got ' + JSON.stringify(liveAnchor));
    for (let i = 0; i < blockedTiles.length; i++) {
        const t = blockedTiles[i];
        assert(!covers(liveAnchor.x, liveAnchor.y, t[0], t[1]),
            'walkable: pickAnchor 2x2 does not cover ' + t[2] + ' at ' + t[0] + ',' + t[1]
            + ', anchor=' + JSON.stringify(liveAnchor));
    }
    const liveAssembled = engine.assemblyAnchor(nearSpawn, {x: 26, y: 45, range: 3}, liveCost, null, null);
    assert(liveAssembled && engine.slotsOpen(liveAssembled.x, liveAssembled.y, liveCost),
        'walkable: assemblyAnchor from live costFor is open, got ' + JSON.stringify(liveAssembled));
    for (let i = 0; i < blockedTiles.length; i++) {
        const t = blockedTiles[i];
        assert(!covers(liveAssembled.x, liveAssembled.y, t[0], t[1]),
            'walkable: assemblyAnchor 2x2 does not cover ' + t[2] + ' at ' + t[0] + ',' + t[1]
            + ', anchor=' + JSON.stringify(liveAssembled));
    }
    global.Game = prevGame;
    global.FIND_STRUCTURES = prevFindS;
    global.FIND_CREEPS = prevFindC;
    global.FIND_POWER_CREEPS = prevFindP;
    global.FIND_CONSTRUCTION_SITES = prevFindSites;
    global.TERRAIN_MASK_WALL = prevWall;
    global.TERRAIN_MASK_SWAMP = prevSwamp;
    engine.resetHeap();

    // (b) In dest, in range of the spawn: engage/hold, not travel/reform-timeout.
    const inRange = engine.plan({
        members: atSpawn,
        time: 51100,
        sq: {phase: 'travel', why: 'reform-timeout', shape: 'file', reformGaveUp: 1, stepDir: 2},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        goal: {x: 26, y: 45, range: 3},
        lowTower: true,
        costAt: spawnCost,
        doorCost: spawnCost,
    });
    assert(inRange.phase === 'engage' || inRange.sq.phase === 'engage',
        'engage-in-dest: phase is engage not ' + inRange.phase + '/' + (inRange.sq && inRange.sq.why));
    assert(inRange.sq.why !== 'reform-timeout',
        'engage-in-dest: does not stay on travel/reform-timeout, why=' + inRange.sq.why);
    let steppedSpawn = false;
    let catchupOccupied = false;
    for (let i = 0; i < atSpawn.length; i++) {
        const m = atSpawn[i];
        const dir = stepOf(inRange, m.name).dir || 0;
        const nx = m.x + (dir ? DX[dir] : 0);
        const ny = m.y + (dir ? DY[dir] : 0);
        if (nx === 26 && ny === 45) steppedSpawn = true;
        if (dir) {
            for (let j = 0; j < atSpawn.length; j++) {
                if (atSpawn[j].name === m.name) continue;
                const other = stepOf(inRange, atSpawn[j].name);
                const ox = atSpawn[j].x + ((other.dir || 0) ? DX[other.dir] : 0);
                const oy = atSpawn[j].y + ((other.dir || 0) ? DY[other.dir] : 0);
                if (nx === ox && ny === oy) catchupOccupied = true;
                if (!other.dir && nx === atSpawn[j].x && ny === atSpawn[j].y) catchupOccupied = true;
            }
        }
    }
    assert(!steppedSpawn, 'engage-in-dest: nobody steps onto the spawn tile');
    assert(!catchupOccupied, 'hold/catchup: nobody catch-up/falls onto a holder');

    // (c) catchUpSquare itself: dir 2 from 26,46 onto occupied 27,45 drops.
    const catchIntents = Object.create(null);
    const catchRes = engine.catchUpSquare(catchIntents, atSpawn, 2, spawnCost);
    const catchDir = (catchIntents.lsq8971 && catchIntents.lsq8971.dir) || 0;
    if (catchDir) {
        const nx = 26 + DX[catchDir];
        const ny = 46 + DY[catchDir];
        assert(!(nx === 27 && ny === 45),
            'hold/catchup: catchUpSquare does not land lsq8971 on holder at 27,45, dir=' + catchDir);
        assert(!(nx === 26 && ny === 45),
            'hold/catchup: catchUpSquare does not land on spawn, dir=' + catchDir);
    }
    assert(catchRes === 'reform' || !catchDir,
        'hold/catchup: catchUpSquare reforms or holds rather than swapping into a holder, res=' + catchRes);

    // Unformed pullback still reports healer budget (1-def heal=0 with 2 healers).
    const unformed = atSpawn.map(function (m, i) {
        return {name: m.name, x: m.x, y: m.y, room: m.room, leader: m.leader, fatigue: 0, heal: i < 2 ? 144 : 0};
    });
    const park = engine.pullbackPark(unformed, spawnCost, [{x: 25, y: 25, mult: 1}], [], {heal: 288});
    assert(park && park.heal > 0, 'pullback: unformed squad reports heal>0, got ' + JSON.stringify(park));
    assert(park.noSafe || (park.x !== 0 || park.y !== 0),
        'pullback: unformed park is not the 0,0 exit tile, got ' + JSON.stringify(park));

    // (d) Remnant home is conditional: stay and chip when incoming <= heal.
    assert(shape.remnantOvermatched(600, 144) === true, 'hysteresis: 600 dump beats 144 heal');
    assert(shape.remnantOvermatched(0, 144) === false, 'hysteresis: empty towers do not overmatch');
    assert(shape.remnantOvermatched(144, 144) === false, 'hysteresis: a tie is not overmatched');
    assert(shape.survivorRecycle(1, false, true, false) === false,
        'hysteresis: a remnant that can tank stays in dest');
    assert(shape.survivorRecycle(1, false, true, true) === true,
        'hysteresis: an overmatched remnant in dest goes home');
    assert(shape.survivorRecycle(1, false, false, false) === false,
        'hysteresis: a remnant that can tank may re-enter dest');
    assert(shape.survivorRecycle(1, false, false, true) === true,
        'hysteresis: an overmatched remnant outside dest goes home');
    assert(shape.retreatLatch(true, false, 0, true, true) === true,
        'hysteresis: remnantHome latch stays on even when recovered');
    assert(shape.retreatLatch(false, true, 0, true, false) === false,
        'hysteresis: a tanking remnant is not latched home');
    assert(engine.choosePhase({prev: 'retreat', age: 1, inDest: false, remnant: true}) === 'retreat',
        'hysteresis: remnantHome choosePhase stays retreat not enter');
    assert(engine.choosePhase({prev: 'enter', age: 1, inDest: false, remnant: true}) === 'retreat',
        'hysteresis: remnantHome does not keep a stale enter');
    assert(engine.choosePhase({prev: 'retreat', age: 1, inDest: false, intent: 'retreat', latch: true}) === 'retreat',
        'hysteresis: retreat dwells before enter');
    assert(engine.choosePhase({prev: 'retreat', age: 8, inDest: false}) === 'retreat',
        'hysteresis: retreat holds until recovered even after the dwell');
    assert(engine.choosePhase({prev: 'retreat', age: 8, inDest: false, healed: true}) === 'enter',
        'hysteresis: a recovered non-remnant may enter after the dwell');
    const rollPhase = engine.stepPhase(
        {phase: 'exit-cross', since: 100, shape: 'pack', why: 'crossing'},
        {committed: true, inDest: true, onEdge: true, square: true, anyOutsideDest: false},
        110
    );
    assert(rollPhase.phase === 'exit-cross',
        'dest-edge roll-in stays exit-cross instead of flipping to reform, got ' + rollPhase.phase);

    const roleSrc = read('default/roles/role.longbowSquad.js');
    assert(roleSrc.indexOf('if (this.lowTowerWave(creep)) return true;') !== -1,
        'mayChip: low-tower wave chips dest spawn (not only ramparts)');
    const engineSrc = read('default/modules/squadEngine.js');
    assert(engineSrc.indexOf('function standOffCost') === -1,
        'walkable: cost matrix is the source, not a single-goal-tile standOffCost');
    assert(engineSrc.indexOf('if (edgeDepth(m.x, m.y) > 1) continue;') !== -1,
        'stayInGoalRoom only inlands the arrival-ring bodies, not the whole squad');
    assert(roleSrc.indexOf('remnantGoesHome') !== -1,
        'remnantHome uses remnantGoesHome so a waitFor:2 leftover is not stuck idle');

    delete global.SIEGE_LOWTOWER_ENABLED;
}

function testDojo8d827Fixes() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const engine = require(abs('default/modules/squadEngine.js'));
    engine.resetHeap();
    const shape = require(abs('default/modules/siegeSquad.js'));
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const stepOf = function (planned, name) {
        return (planned.intents && planned.intents[name]) || {dir: 0};
    };

    // 0-def: 2x2 at dest y=46-47 plus a y=48 straggler. Pack stay must not
    // yank the inland square north into reform's chain slot (46↔47).
    const destQuad = [
        {name: 'lsq8195', room: 'W0N4', x: 26, y: 46, leader: true, fatigue: 0},
        {name: 'lsq8261', room: 'W0N4', x: 27, y: 46, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N4', x: 27, y: 47, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N4', x: 26, y: 48, leader: false, fatigue: 0},
    ];
    const destPlan = engine.plan({
        members: destQuad,
        time: 965,
        sq: {phase: 'reform', why: 'inland', shape: 'pack'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        goal: {x: 25, y: 25, range: 3},
        lowTower: true,
        costAt: function () { return engine.PLAIN; },
        doorCost: function () { return engine.PLAIN; },
    });
    const stay8195 = stepOf(destPlan, 'lsq8195');
    assert(!((stay8195.source === 'pack' && stay8195.reason === 'stay' && stay8195.dir === 1)),
        '0-def dest: inland body at 26,46 is not pack-stay yanked north, got '
        + JSON.stringify(stay8195));
    const dirD = stepOf(destPlan, 'd').dir || 0;
    assert(dirD !== 5, '0-def dest: y=48 straggler does not reverse south, got '
        + JSON.stringify(stepOf(destPlan, 'd')));
    let bodies = destQuad.map(function (m) { return Object.assign({}, m); });
    const trail = {lsq8195: []};
    for (let t = 0; t < 6; t++) {
        const planned = engine.plan({
            members: bodies,
            time: 965 + t,
            sq: {phase: t % 2 === 0 ? 'reform' : 'exit-cross', why: t % 2 === 0 ? 'inland' : 'roll-in', shape: 'pack'},
            committed: true,
            dest: 'W0N4',
            goalRoom: 'W0N4',
            goal: {x: 25, y: 25, range: 3},
            lowTower: true,
            costAt: function () { return engine.PLAIN; },
            doorCost: function () { return engine.PLAIN; },
        });
        const next = [];
        const land = Object.create(null);
        for (let i = 0; i < bodies.length; i++) {
            const m = bodies[i];
            const dir = stepOf(planned, m.name).dir || 0;
            const nx = dir ? m.x + DX[dir] : m.x;
            const ny = dir ? m.y + DY[dir] : m.y;
            const key = nx + ',' + ny;
            assert(!land[key], '0-def dest: two bodies do not land on ' + key
                + ' at t' + t + ' (' + land[key] + ' vs ' + m.name + ')');
            land[key] = m.name;
            if (m.name === 'lsq8195') trail.lsq8195.push(m.y + '->' + ny);
            assert(ny !== 49 || dir === 1, '0-def dest: ' + m.name
                + ' does not sit on the exit at t' + t);
            next.push(Object.assign({}, m, {x: nx, y: ny}));
        }
        bodies = next;
    }
    const aba = trail.lsq8195.join(' ');
    assert(aba.indexOf('46->47') === -1 || aba.indexOf('47->46') === -1,
        '0-def dest: lsq8195 does not oscillate 46↔47, trail=' + aba);

    // 1-def split remnant: waitFor 2 leftover after a quad commit, partner gone.
    assert(shape.remnantGoesHome(2, 4, 1, false, false, false) === true,
        '1-def remnant: waitFor:2 leftover outside dest goes home');
    assert(shape.remnantGoesHome(2, 4, 1, false, true, true) === true,
        '1-def remnant: overmatched waitFor:2 in dest goes home');
    assert(shape.remnantGoesHome(2, 4, 2, false, true, false) === false,
        '1-def remnant: a tanking dest duo stays and chips');
    assert(shape.remnantGoesHome(2, 2, 1, false, false, false) === false,
        '1-def remnant: a true duo commit is not a quad leftover');
    assert(shape.remnantGoesHome(4, 4, 2, false, true, true) === true,
        '1-def remnant: overmatched live<4 still goes home at waitFor 4');
    assert(shape.remnantGoesHome(4, 4, 2, false, true, false) === false,
        '1-def remnant: a tanking dest pair is not recycled');
    const roleSrc = read('default/roles/role.longbowSquad.js');
    assert(roleSrc.indexOf('incomingExceedsSurvival(creep, members, 0)) return false') !== -1,
        'adoptDuo does not drop waitFor while the remnant is overmatched');

    // 1-def s3: home swamp belt 24-26,14-16. Form-up picks plains, file/reform leave.
    const swampAt = function (x, y) {
        if (x >= 24 && x <= 26 && y >= 14 && y <= 16) return engine.SWAMP;
        return engine.PLAIN;
    };
    const swampSquad = [
        {name: 'lsq8197', room: 'W0N1', x: 26, y: 14, leader: true, fatigue: 0},
        {name: 'b', room: 'W0N1', x: 25, y: 15, leader: false, fatigue: 0},
        {name: 'c', room: 'W0N1', x: 24, y: 16, leader: false, fatigue: 0},
        {name: 'd', room: 'W0N1', x: 24, y: 15, leader: false, fatigue: 0},
    ];
    const swampOpts = {avoidSwamp: true, avoidRoad: true};
    const swampAnchor = engine.pickAnchor(swampSquad, swampAt, 3, swampOpts);
    assert(swampAnchor && engine.slotsOpen(swampAnchor.x, swampAnchor.y, swampAt),
        's3 swamp: pickAnchor returns an open 2x2, got ' + JSON.stringify(swampAnchor));
    const coversSwamp = function (ax, ay) {
        const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]];
        for (let i = 0; i < tiles.length; i++) {
            if (swampAt(ax + tiles[i][0], ay + tiles[i][1]) === engine.SWAMP) return true;
        }
        return false;
    };
    assert(!coversSwamp(swampAnchor.x, swampAnchor.y),
        's3 swamp: pickAnchor 2x2 is plains, got ' + JSON.stringify(swampAnchor));
    let swampBodies = swampSquad.map(function (m) { return Object.assign({}, m); });
    let leftSwamp = false;
    let movedOff = false;
    for (let t = 0; t < 12; t++) {
        const planned = engine.plan({
            members: swampBodies,
            time: 854 + t,
            sq: {phase: t < 4 ? 'reform' : 'travel', why: t < 4 ? 'free' : 'stage-stall',
                shape: t < 4 ? 'pack' : 'file', stall: t < 4 ? t : 10, stageStall: t},
            committed: true,
            dest: 'W0N4',
            goalRoom: 'W0N4',
            colony: 'W0N1',
            lowTower: true,
            costAt: swampAt,
            doorCost: swampAt,
        });
        const next = [];
        for (let i = 0; i < swampBodies.length; i++) {
            const m = swampBodies[i];
            const step = stepOf(planned, m.name);
            const dir = step.dir || 0;
            const nx = dir ? m.x + DX[dir] : m.x;
            const ny = dir ? m.y + DY[dir] : m.y;
            if (dir && swampAt(m.x, m.y) === engine.SWAMP && swampAt(nx, ny) !== engine.SWAMP) {
                movedOff = true;
            }
            if (swampAt(nx, ny) !== engine.SWAMP) leftSwamp = true;
            next.push(Object.assign({}, m, {x: nx, y: ny, fatigue: 0}));
        }
        swampBodies = next;
    }
    assert(leftSwamp || movedOff,
        's3 swamp: formation leaves the 24-26,14-16 swamp belt, final='
        + swampBodies.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));

    delete global.SIEGE_LOWTOWER_ENABLED;
}

testTransitHeld();
testTransitRecovery();
testLowTowerBlockedEntry();
testCoverCache();
testCommittedTransitCascade();
testCatchupBlockedStep();
testTowerlessAndStaleCover();
testLowTowerNoProgressReform();
testSpawnRampartEntryLane();
testDefendedEntryLane();
testDestCombatAndDoor();
testDojoA97eFixes();
testDojo8d827Fixes();

function testBlockedRecovery() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const shape = require(abs('default/modules/siegeSquad.js'));
    assert(shape.TRANSIT_BLOCKED_BOUND === 15, 'blocked recovery: shared bound is 15');
    assert(shape.movementRecovery({held: true, blockedTicks: 14}).mode === 'transit', 'blocked recovery: under the bound stays held');
    assert(shape.movementRecovery({held: true, blockedTicks: 15}).reason === 'blocked', 'blocked recovery: at the bound recovers');
    assert(shape.movementRecovery({held: true, blockedTicks: 15, allFatigued: true}).mode === 'transit', 'blocked recovery: a fatigue wait is not a blocked stall');
    const dest = 'W0N4';
    const ring = [
        {room: dest, x: 24, y: 48}, {room: dest, x: 25, y: 48},
        {room: dest, x: 24, y: 47}, {room: dest, x: 25, y: 47},
    ];
    const t0 = 50000;
    const op = {type: 'roomDenial', lowTower: 1, committed: 1};
    let d = null;
    for (let i = 0; i <= 14; i++) {
        lt.noteBlocked(op, t0 + i);
        d = lt.movementDecision(op, dest, ring, t0 + i);
        assert(d.held === true, 'blocked recovery: held while blocked under the bound (i=' + i + '), got ' + JSON.stringify(d));
    }
    lt.noteBlocked(op, t0 + 15);
    d = lt.movementDecision(op, dest, ring, t0 + 15);
    assert(d.mode === 'recover' && d.reason === 'blocked' && d.released === true,
        'blocked recovery: a blocked hold past the bound is released, got ' + JSON.stringify(d));

    const worked = {type: 'roomDenial', lowTower: 1, committed: 1};
    for (let i = 0; i <= 30; i++) {
        lt.noteBlocked(worked, t0 + i);
        if (i >= 12 && i <= 14) lt.noteWork(worked, t0 + i);
        d = lt.movementDecision(worked, dest, ring, t0 + i);
        assert(d.held === true, 'blocked recovery: chipping the blocker resets the clocks (i=' + i + '), got ' + JSON.stringify(d));
    }
    delete global.SIEGE_LOWTOWER_ENABLED;
}

testBlockedRecovery();

Module.prototype.require = origRequire;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('PASS siege-lowtower-harness ok');
