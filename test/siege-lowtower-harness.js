/*
 * Siege stage 2 (SB-64): low-tower unboosted quad, behind a flag that
 * defaults OFF. No Screeps VM.
 * Run: node test/siege-lowtower-harness.js
 */

'use strict';

const path = require('path');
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
const STUBS = {
    bodySiegeBoosts: {
        getSiegeTowerDamage: () => body.damage,
        getMaxSiegeHealParts: () => body.parts,
    },
};
const MAP = {
    siegeLowTower: abs('default/modules/siegeLowTower.js'),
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
}

function mkIntel(towers, extra) {
    return Object.assign({name: 'W0N4', owner: 'Enemy', towers: towers, level: 8, safemode: 0, lastObservation: 49990}, extra || {});
}

const lt = require(MAP.siegeLowTower);
global.__ltReset = lt._resetCacheForTest;
const gate = require(abs('default/modules/offensiveGate.js'));

function testFlagOff() {
    reset();
    assert(lt.LOWTOWER_ENABLED === false, 'LOWTOWER_ENABLED constant is false');
    assert(lt.enabled() === false, 'the flag defaults off');
    assert(lt.eligible(mkIntel(1)) === false, 'flag off: a one-tower room is not eligible');
    assert(lt.eligible(mkIntel(0)) === false, 'flag off: a towerless room is not eligible');
    assert(lt.applies({type: 'roomDenial'}, mkIntel(1)) === false, 'flag off: applies is false');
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
    lt.stamp(stale, mkIntel(3), 'W0N4');
    assert(stale.lowTower === undefined, 'stamp clears itself when the op no longer applies');
}

function testAbort() {
    reset();
    global.SIEGE_LOWTOWER_ENABLED = true;
    const op = {type: 'roomDenial', manual: true, lowTower: 1};
    Memory.targetRooms.W0N4 = op;
    INTEL.W0N4 = mkIntel(2);
    let out = lt.sweep(Game.time);
    assert(out.length === 1 && out[0].key === 'W0N4' && out[0].why === 'towers',
        'a stamped op that grew to two towers aborts as towers, manual included, got ' + JSON.stringify(out));
    assert(lt.abortReason(op, mkIntel(2), Game.time) === 'towers', 'abortReason is towers over one tower');

    INTEL.W0N4 = mkIntel(1);
    body.damage = 900;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === 'cover', 'abortReason is cover when the quad no longer out-heals');
    body.damage = 600;
    assert(lt.abortReason(op, INTEL.W0N4, Game.time) === '', 'a healthy stamped op does not abort');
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
}

// CPU: the cover verdict is cached per room for COVER_TTL ticks; a tower-count
// change or the TTL refreshes it, so repeated planner/spawn asks cost one model call.
function testCoverCache() {
    reset();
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
testSeededAndSweep();
testAbort();
testCap();
testCoverCache();

Module.prototype.require = origRequire;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('PASS siege-lowtower-harness ok');
