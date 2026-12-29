/*
 * Node-only checks for the scheduling decisions. No Screeps globals.
 * Run: node test/scheduler.test.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const sched = require(path.join(__dirname, '../default/modules/module.scheduler.js'));

function testThrottle() {
    const calm = sched.throttleMultiplier(10000, 200, 292, sched.FLEX_STOP_AT, sched.FLEX_THROTTLE_AT);
    assert.strictEqual(calm, 1, 'full bucket under 90% of limit does not stretch');

    const hot = sched.throttleMultiplier(10000, 280, 292, sched.FLEX_STOP_AT, sched.FLEX_THROTTLE_AT);
    assert.ok(hot > 1.4 && hot < 1.8, '280/292 at a full bucket stretches, got ' + hot);

    const dipped = sched.throttleMultiplier(7400, 280, 292, sched.FLEX_STOP_AT, sched.FLEX_THROTTLE_AT);
    assert.ok(dipped > hot, 'bucket 7400 stretches more than a full bucket');

    const stopped = sched.flexInterval(1, 3000, 100, 292);
    assert.strictEqual(stopped, 0, 'bucket at the flex floor does not run optional work');

    const hotInterval = sched.flexInterval(1, 10000, 280, 292);
    assert.strictEqual(hotInterval, 2, 'a hot tick runs interval-1 flex work every other slot');
}

function testPlanner() {
    assert.strictEqual(sched.plannerPeriod(100, 292, 10000, true), 1);
    assert.strictEqual(sched.plannerPeriod(100, 292, 1000, false), 0);
    assert.strictEqual(sched.plannerPeriod(100, 292, 10000, false), 5);
    assert.strictEqual(sched.plannerPeriod(280, 292, 10000, false), 10);
    assert.strictEqual(sched.plannerPeriod(300, 292, 10000, false), 20);
    assert.strictEqual(sched.plannerPeriod(100, 292, 7400, false), 10);
    assert.strictEqual(sched.plannerPeriod(100, 292, 4000, false), 20);
}

function testIntelGate() {
    const fresh = sched.intelNeedsRefresh({microUpdate: 1000, cached: 1000, threatLevel: 0}, 1100, 1500, 150);
    assert.strictEqual(fresh.due, false);

    const light = sched.intelNeedsRefresh({microUpdate: 1000, cached: 1000}, 1160, 1500, 150);
    assert.strictEqual(light.due, true);
    assert.strictEqual(light.firstVision, false);

    const threat = sched.intelNeedsRefresh({microUpdate: 1000, cached: 1000, threatLevel: 2}, 1160, 1500, 150);
    assert.strictEqual(threat.threat, true);

    const missing = sched.intelNeedsRefresh(null, 1160, 1500, 150);
    assert.strictEqual(missing.firstVision, true);

    const heavy = sched.intelNeedsRefresh({microUpdate: 2000, cached: 100}, 1700, 1500, 150);
    assert.strictEqual(heavy.due, true, 'cached lifetime still forces a refresh when the light window is fresh');

    // Budget: four peaceful refreshes, then delay. Threat and first vision ignore the cap.
    global.Game = {time: 50, cpu: {bucket: 10000, limit: 292, tickLimit: 500, getUsed: () => 10}};
    sched.beginTick();
    assert.strictEqual(sched.allowNonThreatIntel(), true);
    assert.strictEqual(sched.allowNonThreatIntel(), true);
    assert.strictEqual(sched.allowNonThreatIntel(), true);
    assert.strictEqual(sched.allowNonThreatIntel(), true);
    assert.strictEqual(sched.allowNonThreatIntel(), false);
    const intel = {microUpdate: 1, cached: 1, threatLevel: 3};
    assert.strictEqual(sched.ownedIntelDue('W1N1', intel, 200, 1500), true, 'threat bypasses a spent intel budget');
    assert.strictEqual(sched.ownedIntelDue('W1N1', null, 200, 1500), true, 'first vision bypasses a spent intel budget');

    const freshRemote = {microUpdate: 50, cached: 50, threatLevel: 0};
    assert.strictEqual(sched.remoteIntelDue({hostileCreeps: [{id: 'inv'}]}, freshRemote, 50), true,
        'live hostiles bypass a fresh remote intel window');
    assert.strictEqual(sched.remoteIntelDue({invaderCore: {level: 0}, hostileCreeps: []}, freshRemote, 50), true,
        'an invader core bypasses a fresh remote intel window');
    assert.strictEqual(sched.remoteIntelDue({hostileCreeps: []}, freshRemote, 50), false,
        'a peaceful fresh remote still waits for the light window');
    const leftover = {microUpdate: 50, cached: 50, threatLevel: 2, invaderTTL: 400};
    assert.strictEqual(sched.remoteIntelDue({hostileCreeps: []}, leftover, 50), true,
        'leftover invaderTTL still runs intel so an empty look can resume the remote');
    global.Memory = {targetRooms: {W0N4: {type: 'roomDenial', lowTower: 1}}};
    assert.strictEqual(sched.remoteIntelDue({name: 'W0N4', hostileCreeps: []}, freshRemote, 50), true,
        'a siege dest with our creeps in it stamps intel even with eDef=0');
    delete global.Memory;
    delete global.Game;
}

function testIdle() {
    global.COMBAT_ROLES = ['attacker', 'defender', 'longbow', 'longbowSquad', 'siegeDuo'];
    const parked = {
        role: 'remoteHarvester',
        hits: 100,
        hitsMax: 100,
        ttl: 800,
        idleSet: true,
        idleUntil: 50,
        time: 40,
        nameCode: 3,
        recheck: 5,
    };
    assert.strictEqual(sched.idleSkipAllowed(parked), true);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {time: 42})), false, 'recheck slot still runs the getter');
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {role: 'defender'})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {role: 'reserver'})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {role: 'reactorClaimer'})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {military: true})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {threat: true})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {onExit: true})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {onSpawnExit: true})), false,
        'idle on a spawn exit still runs the getter');
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {onSpawnExit: true, spawnJob: true})), true,
        'hub / fastfill on a spawn seat may stay skipped');
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {hits: 90})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {ttl: 1490})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {idleSet: false})), false);
    assert.strictEqual(sched.idleSkipAllowed(Object.assign({}, parked, {trailer: true})), false);
    assert.strictEqual(sched.nameCode('hauler1'), sched.nameCode('hauler1'));

    global.Game = {time: 50, cpu: {bucket: 10000, limit: 20, tickLimit: 500}};
    const spawn = {my: true, pos: {x: 21, y: 25}};
    assert.strictEqual(sched.onSpawnEight({spawns: [spawn]}, 21, 26), true, 'tile south of the spawn is an exit');
    assert.strictEqual(sched.onSpawnEight({spawns: [spawn]}, 21, 25), false, 'the spawn tile itself is not an exit');
    assert.strictEqual(sched.onSpawnEight({spawns: [spawn]}, 21, 27), false, 'range 2 is not one of the 8');
    assert.strictEqual(sched.onSpawnEight({spawns: [spawn]}, 25, 25), false, 'far tile is not an exit');
    delete global.Game;
    assert.strictEqual(sched.spawnJobExempt({role: 'hubManager'}, {x: 21, y: 24}), true);
    assert.strictEqual(sched.spawnJobExempt({role: 'fastFiller', inPlace: 1}, {x: 22, y: 25}), true);
    assert.strictEqual(sched.spawnJobExempt({role: 'hauler'}, {x: 21, y: 26}), false);
    assert.strictEqual(sched.spawnJobExempt({role: 'longbow', grouped: true}, {x: 21, y: 26}), true);
    assert.strictEqual(sched.spawnJobExempt({role: 'attacker', military: true}, {x: 21, y: 26}), true);
}

function testRoomPhase() {
    assert.strictEqual(sched.roomPhase('W10N10', 1), 0);
    assert.strictEqual(sched.roomPhase('W10N10', 8), sched.roomPhase('W10N10', 8));
    assert.ok(sched.roomPhase('W10N10', 8) >= 0 && sched.roomPhase('W10N10', 8) < 8);
}

function testSpawnEightMemo() {
    let myReads = 0;
    const mkSpawn = (x, y) => ({get my() { myReads++; return true; }, pos: {x, y}});
    global.Game = {time: 100, cpu: {bucket: 10000, limit: 20, tickLimit: 500}};

    const room = {name: 'W1N1', spawns: [mkSpawn(21, 25)]};
    for (let i = 0; i < 20; i++) {
        assert.strictEqual(sched.onSpawnEight(room, 21, 26), true, 'south of spawn is an exit');
        assert.strictEqual(sched.onSpawnEight(room, 21, 25), false, 'spawn tile itself is not an exit');
    }
    assert.strictEqual(myReads, 1, 'many idle creeps in one tick walk the spawn list once');

    global.Game.time = 101;
    sched.onSpawnEight(room, 21, 26);
    assert.strictEqual(myReads, 2, 'a later tick rebuilds the memo');

    room.spawns = [mkSpawn(21, 25), mkSpawn(30, 30)];
    assert.strictEqual(sched.onSpawnEight(room, 31, 31), true, 'a spawn list change rebuilds and includes the new spawn');
    assert.strictEqual(myReads, 4, 'spawn list change walks both spawns');

    const other = {name: 'W2N2', spawns: [mkSpawn(10, 10)]};
    assert.strictEqual(sched.onSpawnEight(other, 11, 11), true, 'other room uses its own memo');
    assert.strictEqual(sched.onSpawnEight(room, 11, 11), false, 'other room memo does not leak into this room');
    assert.strictEqual(sched.onSpawnEight(null, 1, 1), false, 'no room is not an exit');
    delete global.Game;
}

function testRotate() {
    global.Game = {time: 1, cpu: {bucket: 10000, limit: 20, tickLimit: 500}};
    const names = ['a', 'b', 'c'];
    const once = sched.rotatedNames(names).slice();
    assert.deepStrictEqual(once, ['b', 'c', 'a']);
    global.Game.time = 3;
    assert.deepStrictEqual(sched.rotatedNames(names).slice(), ['a', 'b', 'c']);
    assert.deepStrictEqual(names, ['a', 'b', 'c'], 'rotation does not mutate the source list');
    delete global.Game;
}

testThrottle();
testPlanner();
testIntelGate();
testIdle();
testRoomPhase();
testRotate();
testSpawnEightMemo();
console.log('scheduler tests passed');
