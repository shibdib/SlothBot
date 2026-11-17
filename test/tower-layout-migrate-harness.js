/*
 * v7 tower migrate must not demolish a built ring.
 * Direct Node, official Screeps constants. No dojo server.
 *
 *   NODE_PATH=test/construction-direct/node_modules \
 *     node --no-node-snapshot test/tower-layout-migrate-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const {load, ENGINE_VERSIONS} = require('./construction-direct/officialEngine');
const {createWorld} = require('./construction-direct/gameRuntime');
const {loadPlanner} = require('./construction-direct/loadPlanner');

const BOT = path.join(__dirname, '..');
const HUB = {x: 25, y: 25};
// Chebyshev 8 from the hub, outside the bunker stamp (radius 5), separated.
const V6_ANCHORS = [
    {x: 25, y: 17},
    {x: 33, y: 21},
    {x: 33, y: 29},
    {x: 25, y: 33},
    {x: 17, y: 29},
    {x: 17, y: 21},
];

function openTerrain() {
    let s = '';
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            s += (x === 0 || y === 0 || x === 49 || y === 49) ? '1' : '0';
        }
    }
    return s;
}

function boot() {
    const engine = load();
    const layout = {
        id: 'tower-layout-migrate',
        room: 'W10N10',
        terrain: openTerrain(),
        controller: {x: 8, y: 8},
        sources: [{x: 40, y: 8}, {x: 8, y: 40}],
        mineral: {x: 42, y: 42, type: 'H'},
    };
    const world = createWorld(layout, engine, {rcl: 1});
    world.installGlobals();
    const loaded = loadPlanner(BOT);
    world.setRcl(8);
    world.beginTick();
    return {world, anchors: loaded.planner.anchors, planDoc: loaded.botRequire('planDoc'), engine};
}

function towerList(room) {
    return room.find(FIND_MY_STRUCTURES, {filter: {structureType: STRUCTURE_TOWER}}) || [];
}

function placeTowers(room, coords) {
    for (let i = 0; i < coords.length; i++) {
        const ret = room.createConstructionSite(coords[i].x, coords[i].y, STRUCTURE_TOWER);
        if (ret !== OK) {
            throw new Error('createConstructionSite ' + coords[i].x + ',' + coords[i].y + ' -> ' + ret);
        }
    }
}

function keysOf(list) {
    return (list || []).map((p) => p.x + ',' + p.y).sort();
}

function writeV6(planDoc, room, coords) {
    const plan = planDoc.createEmptyPlan({mode: 'bunker'});
    plan.anchors.hub = {x: HUB.x, y: HUB.y};
    plan.anchors.towers = coords.map((p) => ({x: p.x, y: p.y}));
    plan.meta.authority = 'plan';
    plan.meta.layoutVersions.towers = 6;
    room.memory.plan = plan;
    room.memory.bunkerHub = {x: HUB.x, y: HUB.y};
    room.memory.towerHubs = plan.anchors.towers.map((p) => ({x: p.x, y: p.y}));
    room.memory.towerLayoutVersion = 6;
    room.memory.towerSealLocked = 1;
    room.memory.towerSealKey = '12:25:25';
    room.memory.towerSealRev = 14;
}

function migrate(world, anchors, planDoc, room) {
    // The boot is a global reset. Inside that window the planner holds the
    // recorded anchors and does not search, so jump past it and exercise the
    // version-mismatch reseat that wiped live rooms.
    world.jumpTime(world.time + 500);
    const before = towerList(room).map((t) => t.id).sort();
    assert.ok(before.length > 0, 'fixture built no towers');
    let destroyed = 0;
    const towers = towerList(room);
    for (let i = 0; i < towers.length; i++) {
        const orig = towers[i].destroy;
        towers[i].destroy = function () {
            destroyed++;
            return orig.apply(this, arguments);
        };
    }
    const first = anchors.ensureTowerHubs(room);
    const alive = towerList(room).map((t) => t.id).sort();
    return {before, alive, destroyed, first, hubs: anchors.resolveTowerHubs(room)};
}

function testSixStay() {
    const {world, anchors, planDoc} = boot();
    const room = world.room;
    placeTowers(room, V6_ANCHORS);
    world.completeSites();
    world.beginTick();
    writeV6(planDoc, room, V6_ANCHORS);

    const pass = migrate(world, anchors, planDoc, room);
    assert.deepStrictEqual(pass.alive, pass.before, 'v7 migrate destroyed a built tower');
    assert.strictEqual(pass.destroyed, 0, 'destroy() was called');
    assert.strictEqual(room.memory.towerLayoutVersion, anchors.TOWER_LAYOUT_VERSION);
    assert.strictEqual(room.memory.plan.meta.layoutVersions.towers, anchors.TOWER_LAYOUT_VERSION);
    assert.deepStrictEqual(keysOf(pass.hubs), keysOf(V6_ANCHORS), 'anchors left the built tiles');

    // Plan sync must not put the version back, or the next visit migrates again.
    planDoc.syncToLegacy(room, planDoc.getPlan(room));
    assert.strictEqual(room.memory.towerLayoutVersion, anchors.TOWER_LAYOUT_VERSION);

    const hubsBefore = keysOf(anchors.resolveTowerHubs(room));
    world.beginTick();
    const second = anchors.ensureTowerHubs(room);
    assert.deepStrictEqual(towerList(room).map((t) => t.id).sort(), pass.before, 'second pass destroyed a tower');
    assert.deepStrictEqual(keysOf(anchors.resolveTowerHubs(room)), hubsBefore, 'second pass moved anchors');
    assert.strictEqual(second.reason, 'existing');
    assert.strictEqual(pass.destroyed, 0);

    // The wipe that hit E44S23 again: version already current, seal fingerprint
    // moved, reseat cooldown expired. That must not be another reset.
    room.memory.dynamicLayout = true;
    room.memory.towerSealLocked = 1;
    room.memory.towerSealKey = '4:10:10';
    room.memory.towerReseatTick = 1;
    const shifted = [];
    for (let x = 20; x <= 30; x++) shifted.push({x, y: 40});
    global.ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(shifted);
    world.beginTick();
    anchors.ensureTowerHubs(room);
    assert.deepStrictEqual(towerList(room).map((t) => t.id).sort(), pass.before, 'seal drift destroyed towers');
    assert.deepStrictEqual(keysOf(anchors.resolveTowerHubs(room)), hubsBefore, 'seal drift moved anchors');

    const reset = anchors.resetTowerLayoutForRoom(room);
    assert.strictEqual(reset.skipped, true);
    assert.strictEqual(reset.reason, 'version_current');
    assert.deepStrictEqual(towerList(room).map((t) => t.id).sort(), pass.before, 'version_current reset destroyed towers');
    console.log('six built v6 towers: migrate destroyed 0, second pass and seal drift were no-ops');
}

function testTopUpKeepsFour() {
    const {world, anchors, planDoc} = boot();
    const room = world.room;
    const four = V6_ANCHORS.slice(0, 4);
    placeTowers(room, four);
    world.completeSites();
    world.beginTick();
    writeV6(planDoc, room, four);

    const pass = migrate(world, anchors, planDoc, room);
    assert.deepStrictEqual(pass.alive, pass.before, 'top-up destroyed a built tower');
    assert.strictEqual(pass.destroyed, 0);
    const hubKeys = keysOf(pass.hubs);
    for (let i = 0; i < four.length; i++) {
        assert.ok(hubKeys.indexOf(four[i].x + ',' + four[i].y) !== -1, 'dropped a built anchor');
    }
    assert.ok(pass.hubs.length > four.length, 'v7 did not add tower hubs (still frozen at 4)');
    assert.ok(pass.hubs.length <= 6, 'more than 6 tower hubs');

    world.beginTick();
    const second = anchors.ensureTowerHubs(room);
    assert.deepStrictEqual(towerList(room).map((t) => t.id).sort(), pass.before);
    assert.deepStrictEqual(keysOf(anchors.resolveTowerHubs(room)), hubKeys);
    assert.strictEqual(second.reason, 'existing');
    console.log('four built towers: kept 4, hubs now ' + pass.hubs.length + ', second pass no-op');
}

function testFirstSealDoesNotMassDestroy() {
    const {world, anchors, planDoc} = boot();
    const room = world.room;
    placeTowers(room, V6_ANCHORS);
    world.completeSites();
    world.beginTick();
    writeV6(planDoc, room, V6_ANCHORS);
    // Path (2): cached seal, no lock, no seal key. resetSealAndTowersForHubMove
    // clears the lock and used to put the room back on the mass-destroy path.
    delete room.memory.towerSealLocked;
    delete room.memory.towerSealKey;
    delete room.memory.towerSealRev;
    const spots = [];
    for (let x = 18; x <= 32; x++) spots.push({x, y: 12});
    global.ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(spots);
    world.jumpTime(world.time + 500);

    const before = towerList(room).map((t) => t.id).sort();
    let destroyed = 0;
    const towers = towerList(room);
    for (let i = 0; i < towers.length; i++) {
        const orig = towers[i].destroy;
        towers[i].destroy = function () {
            destroyed++;
            return orig.apply(this, arguments);
        };
    }
    anchors.ensureTowerHubs(room, {forceSearch: true});
    const alive = towerList(room).map((t) => t.id).sort();
    assert.deepStrictEqual(alive, before, 'first-seal re-pick destroyed a legal tower');
    assert.strictEqual(destroyed, 0, 'first-seal destroy count ' + destroyed);
    console.log('unlocked seal, no key, 6 legal towers: destroyed ' + destroyed);

    // Hub move clears the lock. The next search must still destroy 0.
    const hub = planDoc.getHub(room);
    anchors.commitCoreHub(room, {x: hub.x + 1, y: hub.y});
    anchors.commitCoreHub(room, {x: hub.x, y: hub.y});
    destroyed = 0;
    anchors.ensureTowerHubs(room, {forceSearch: true});
    assert.strictEqual(towerList(room).length, 6, 'hub move cleared towers');
    assert.strictEqual(destroyed, 0, 'post-hub-move destroy count ' + destroyed);
    console.log('after seal lock cleared by a hub move: destroyed ' + destroyed);
}

function testForbiddenWaitsForReplacement() {
    const {world, anchors, planDoc} = boot();
    const room = world.room;
    const coords = V6_ANCHORS.slice(0, 5).concat([{x: HUB.x, y: HUB.y}]);
    placeTowers(room, coords);
    world.completeSites();
    world.beginTick();
    writeV6(planDoc, room, coords);
    const center = towerList(room).filter((t) => t.pos.x === HUB.x && t.pos.y === HUB.y);
    assert.strictEqual(center.length, 1, 'hub-tile tower did not build');
    const legalIds = towerList(room).map((t) => t.id).filter((id) => id !== center[0].id).sort();

    // Hostiles: even the illegal tower stays.
    room.memory.dangerousAttack = 1;
    world.jumpTime(world.time + 500);
    let destroyed = 0;
    const towers = towerList(room);
    for (let i = 0; i < towers.length; i++) {
        const orig = towers[i].destroy;
        towers[i].destroy = function () {
            destroyed++;
            return orig.apply(this, arguments);
        };
    }
    anchors.ensureTowerHubs(room, {forceSearch: true});
    assert.strictEqual(destroyed, 0, 'destroyed a tower while hostiles were up');
    assert.strictEqual(towerList(room).length, 6);

    delete room.memory.dangerousAttack;
    world.beginTick();
    anchors.ensureTowerHubs(room, {forceSearch: true});
    const alive = towerList(room);
    assert.strictEqual(destroyed, 1, 'illegal tower destroy count ' + destroyed);
    assert.strictEqual(alive.length, 5, 'more than one tower was removed');
    const aliveIds = alive.map((t) => t.id).sort();
    assert.deepStrictEqual(aliveIds, legalIds, 'a legal tower was removed');
    world.beginTick();
    anchors.ensureTowerHubs(room);
    assert.strictEqual(destroyed, 1, 'a second pass destroyed another tower');
    assert.strictEqual(towerList(room).length, 5);
    console.log('hub-stamp tower: destroyed 0 with hostiles, then 1, legal towers kept');
}

const started = Date.now();
testSixStay();
testTopUpKeepsFour();
testFirstSealDoesNotMassDestroy();
testForbiddenWaitsForReplacement();
console.log('ok tower-layout-migrate engine ' + ENGINE_VERSIONS.engine
    + ' common ' + ENGINE_VERSIONS.common
    + ' driver ' + ENGINE_VERSIONS.driver
    + ' (' + (Date.now() - started) + ' ms)');
