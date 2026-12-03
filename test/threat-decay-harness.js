/*
 * Threat decay curve. No Screeps VM.
 * Run: node test/threat-decay-harness.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const decay = require(path.join(__dirname, '../default/modules/module.threatDecay.js'));

const SPAN = decay.THREAT_DECAY_TICKS;

function testSnapAndHold() {
    const seen = decay.observeThreat(null, 4, 1000);
    assert.strictEqual(seen.level, 4);
    assert.strictEqual(seen.peak, 4);
    assert.strictEqual(seen.since, 1000);

    const still = decay.observeThreat(seen, 4, 1500);
    assert.strictEqual(still.level, 4, 'hostiles still in the room do not decay');
    assert.strictEqual(still.since, 1500, 'the clock restarts on a live sighting');

    const empty = decay.observeThreat(null, 0, 1000);
    assert.strictEqual(empty.level, 0);
    assert.strictEqual(empty.peak, 0);
}

function testLine() {
    const anchor = {peak: 4, since: 1000};
    assert.strictEqual(decay.observeThreat(anchor, 0, 1000).level, 4);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1050).level, 3);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1100).level, 2);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1150).level, 1);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1200).level, 0);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1200).peak, 0, 'the anchor clears at the end of the window');

    let prev = 4;
    for (let t = 0; t <= SPAN; t += 1) {
        const level = decay.observeThreat(anchor, 0, 1000 + t).level;
        assert.ok(level <= prev + 1e-9, 'the line never rises, t=' + t);
        assert.ok(Math.abs(level - (t >= SPAN ? 0 : 4 * (1 - t / SPAN))) < 1e-9, 'linear at t=' + t);
        prev = level;
    }
}

function testInstantReturn() {
    const anchor = {peak: 4, since: 1000};
    const weaker = decay.observeThreat(anchor, 2, 1050);
    assert.strictEqual(weaker.level, 2, 'a live sighting replaces the line the same tick');
    assert.strictEqual(weaker.since, 1050);
    assert.strictEqual(weaker.peak, 2);

    const bigger = decay.observeThreat(anchor, 5, 1100);
    assert.strictEqual(bigger.level, 5);
    assert.strictEqual(bigger.peak, 5);
    assert.strictEqual(bigger.since, 1100);
}

function testReadAndHold() {
    assert.strictEqual(decay.readThreat(null, 1100), 0);
    assert.strictEqual(decay.readThreat({threatLevel: 3, _tp: 1, _tt: 1000}, 1800), 3,
        'a live classification beats a stale anchor');

    const cooling = {_tp: 4, _tt: 1000};
    assert.strictEqual(decay.readThreat(cooling, 1100), 2);
    assert.strictEqual(decay.readThreat(cooling, 1200), 0);

    const level2 = {_tp: 2, _tt: 1000};
    assert.ok(decay.readThreat(level2, 1001) < 2, 'a level-2 line drops under 2 immediately');
    assert.strictEqual(decay.threatHolds(level2, 1001, 2), true, 'the tail still counts as the contact');
    assert.strictEqual(decay.threatHolds(level2, 1199, 2), true);
    assert.strictEqual(decay.threatHolds(level2, 1200, 2), false);

    assert.strictEqual(decay.threatHolds({threatLevel: 4}, 5000, 3), true);
    assert.strictEqual(decay.threatHolds({threatLevel: 1, _tp: 1, _tt: 1000}, 1000, 2), false);
}

function testAnchorWrites() {
    const intel = {};
    assert.strictEqual(decay.writeThreatAnchor(intel, 4, 1000), 4);
    assert.strictEqual(intel._tp, 4);
    assert.strictEqual(intel._tt, 1000);

    decay.writeThreatAnchor(intel, 4, 1003);
    assert.strictEqual(intel._tt, 1003);

    const since = intel._tt;
    const level = decay.writeThreatAnchor(intel, 0, 1103);
    assert.strictEqual(level, 2);
    assert.strictEqual(intel._tt, since, 'an empty room does not move the anchor');
    assert.strictEqual(intel._tp, 4);

    decay.writeThreatAnchor(intel, 0, 1003 + SPAN);
    assert.ok(!intel._tp && !intel._tt, 'expired anchors leave intel');

    const snap = {};
    decay.writeThreatAnchor(snap, 5, 2000);
    decay.writeThreatAnchor(snap, 2, 2001);
    assert.strictEqual(snap._tp, 2);
    assert.strictEqual(decay.readThreat(snap, 2001), 2);
}

const DIPLOMACY = path.join(__dirname, '../default/modules/module.diplomacy.js');

// Pull the static trackThreat method text out of module.diplomacy.js. The
// module itself is never loaded, so its profiler and globals never run.
function extractTrackThreat() {
    const src = fs.readFileSync(DIPLOMACY, 'utf8');
    const start = src.indexOf('static trackThreat(creep) {');
    assert.ok(start !== -1, 'trackThreat is present in module.diplomacy.js');
    let depth = 0;
    let end = -1;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) {
                end = i + 1;
                break;
            }
        }
    }
    assert.ok(end > start, 'trackThreat body closes');
    return src.slice(start, end);
}

const TRACK_SRC = extractTrackThreat();

function newCalls() {
    return {towers: 0, stand: 0, purge: 0, intelHits: 0};
}

// Binds trackThreat to stub globals. Counters record the side-effect helpers.
function makeTrackThreat(env, calls) {
    const params = [
        'Game', 'INTEL', 'Memory', 'MY_USERNAME', 'FRIENDLIES', 'FRIENDLIES_SET',
        'RANGED_ATTACK', 'ATTACK', 'require', 'noteHostileTowers',
        'applyOwnedHostileStanding', 'purgeBadRoute',
        'TRACK_THREAT_COOLDOWN', 'STANDING_FLOOR',
        'return (class DiplomacyControl {\n' + TRACK_SRC + '\n}).trackThreat;',
    ];
    const factory = new Function(...params);
    const requireStub = function () {
        return {
            noteHit() { calls.intelHits++; },
            noteBoost() {},
        };
    };
    return factory(
        env.Game, env.INTEL, env.Memory, 'Bob', ['Ally'], new Set(['Ally']),
        'ranged_attack', 'attack', requireStub,
        function () { calls.towers++; },
        function () { calls.stand++; },
        function () { calls.purge++; },
        20, -1500
    );
}

// Memory object whose _lastHits setter counts every write.
function makeMemory(initial) {
    const memory = {};
    const box = {writes: 0};
    let value = initial;
    Object.defineProperty(memory, '_lastHits', {
        configurable: true,
        enumerable: true,
        get() { return value; },
        set(v) {
            box.writes++;
            value = v;
        },
    });
    return {memory, box};
}

function makeRoom(owned, hostiles) {
    return {
        name: 'W1N1',
        controller: {my: !!owned},
        hostileCreeps: hostiles || [],
    };
}

function makeCreep(room, memory, hits, hitsMax) {
    return {id: 'c1', room, memory, hits, hitsMax};
}

function testTrackThreatWriteSkip() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(1000);
    const room = makeRoom(false, []);
    const creep = makeCreep(room, m.memory, 1000, 1000);
    track(creep);
    track(creep);
    assert.strictEqual(m.box.writes, 0, 'unchanged hits do not write memory._lastHits');
    assert.strictEqual(m.memory._lastHits, 1000);
    assert.strictEqual(calls.stand, 0);
}

function testTrackThreatFirstSighting() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(undefined);
    const room = makeRoom(false, []);
    const creep = makeCreep(room, m.memory, 1000, 1000);
    track(creep);
    assert.strictEqual(m.box.writes, 1, 'the first sighting stores hits');
    assert.strictEqual(m.memory._lastHits, 1000);
    assert.strictEqual(env.INTEL.W1N1.lastCombat, undefined,
        'full health on first sighting is not damage');
}

function testTrackThreatDropIsDamage() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(1000);
    const room = makeRoom(false, []);
    const creep = makeCreep(room, m.memory, 800, 1000);
    track(creep);
    assert.strictEqual(env.INTEL.W1N1.lastCombat, 1000, 'a hits drop still marks combat');
    assert.strictEqual(env.INTEL.W1N1.armedHostile, 1000);
    assert.strictEqual(m.memory._lastHits, 800, 'a drop stores the new hits');
    assert.strictEqual(m.box.writes, 1);
}

function testTrackThreatDamageStillScoresStanding() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(1000);
    const raider = {
        owner: {username: 'Raider'},
        body: [],
        hasActiveBodyparts(type) { return type === 'attack'; },
        pos: {inRangeTo() { return false; }, isNearTo() { return true; }},
    };
    const room = makeRoom(false, [raider]);
    track(makeCreep(room, m.memory, 900, 1000));
    assert.strictEqual(env.Memory._userList.Raider.standing, -3.5,
        'damage from a melee hostile still lowers standing');
    assert.strictEqual(env.Memory._userList.Raider.lastAggression, 1000);
    assert.strictEqual(calls.intelHits, 1, 'playerIntel.noteHit still runs on damage');
}

function testTrackThreatHealThenDrop() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(800);
    const room = makeRoom(false, []);
    const creep = makeCreep(room, m.memory, 1000, 1000);
    track(creep);
    assert.strictEqual(m.memory._lastHits, 1000, 'a heal updates the stored hits');
    assert.strictEqual(m.box.writes, 1);
    assert.strictEqual(env.INTEL.W1N1 && env.INTEL.W1N1.lastCombat, undefined,
        'a heal is not damage');

    env.Game.time = 1001;
    creep.hits = 900;
    track(creep);
    assert.strictEqual(env.INTEL.W1N1.lastCombat, 1001,
        'a later drop after a heal is still damage');
    assert.strictEqual(m.memory._lastHits, 900);
}

function testTrackThreatQuietOwnedRoom() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(1000);
    const room = makeRoom(true, []);
    track(makeCreep(room, m.memory, 1000, 1000));
    track(makeCreep(room, m.memory, 1000, 1000));
    assert.strictEqual(room._threatQuietTick, 1000, 'a quiet room records its tick');
    assert.strictEqual(calls.stand, 0, 'a quiet owned room does not run standing');
    assert.strictEqual(calls.towers, 0, 'an owned room does not note hostile towers');
}

function testTrackThreatOwnedHostilesUndamaged() {
    const env = {Game: {time: 1000}, INTEL: {}, Memory: {}};
    const calls = newCalls();
    const track = makeTrackThreat(env, calls);
    const m = makeMemory(1000);
    const room = makeRoom(true, [{}]);
    track(makeCreep(room, m.memory, 1000, 1000));
    assert.strictEqual(calls.stand, 1,
        'owned room with hostiles runs standing for an undamaged creep');
    assert.strictEqual(m.box.writes, 0);
}

function main() {
    testSnapAndHold();
    testLine();
    testInstantReturn();
    testReadAndHold();
    testAnchorWrites();
    testTrackThreatWriteSkip();
    testTrackThreatFirstSighting();
    testTrackThreatDropIsDamage();
    testTrackThreatDamageStillScoresStanding();
    testTrackThreatHealThenDrop();
    testTrackThreatQuietOwnedRoom();
    testTrackThreatOwnedHostilesUndamaged();
    console.log('threat-decay-harness: ok');
}

main();
