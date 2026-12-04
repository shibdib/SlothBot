/*
 * Fastfill layout: new claims only, sitter battery, filler, hauler exclusion.
 * No Screeps VM. Run: node test/fastfill-layout-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
require('./screeps-resolve');

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.RESOURCE_ENERGY = 'energy';
global.Game = {time: 1, getObjectById: function () { return null; }};
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.OBSTACLE_OBJECT_TYPES = ['spawn', 'extension', 'link', 'storage', 'tower', 'terminal'];

const templates = require(path.join(__dirname, '../default/modules/roomPlanner/planTemplates.js'));
const planDoc = require(path.join(__dirname, '../default/modules/roomPlanner/planDoc.js'));
const filler = require(path.join(__dirname, '../default/roles/role.fastFiller.js'));
const hub = require(path.join(__dirname, '../default/modules/spawning/spawnHub.js'));

function cheby(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function openTerrain() {
    return {get() { return 0; }};
}

function emptyRoom(memory) {
    return {name: 'E21N15', memory: memory || {}};
}

function testStamp() {
    const seats = templates.FASTFILL_SEAT_OFFSETS;
    const roads = templates.FASTFILL_ROAD_OFFSETS;
    const cluster = templates.FASTFILL_CLUSTER_OFFSETS;
    const buffers = templates.FASTFILL_BUFFER_OFFSETS;
    const roadKeys = new Set(roads.map(p => p.x + ',' + p.y));

    assert.strictEqual(seats.length, 10, 'ten sitter seats (4 per square + 2 hub)');
    assert.strictEqual(cluster.length, 37, 'cluster size ' + cluster.length);
    assert.ok(templates.FASTFILL_OUTER_OFFSETS.length >= 22, 'outer pool covers the 60 cap');
    const geom = templates.geomFor(0);
    assert.strictEqual(geom.towers.length, 6, 'six towers');
    assert.strictEqual(geom.labs.length, 10, 'ten labs');
    assert.strictEqual(geom.core.filter(c => c.structureType === 'spawn').length, 3, 'three spawns');
    assert.strictEqual(geom.squareLinks.length, 2, 'two square-center links');
    for (let i = 0; i < seats.length; i++) {
        assert.ok(!roadKeys.has(seats[i].x + ',' + seats[i].y), 'seat is not a road');
        const nearWork = cluster.some(c => cheby(seats[i], c) <= 1)
            || buffers.some(b => cheby(seats[i], b) <= 1);
        assert.ok(nearWork, 'seat ' + i + ' touches an extension, container, or link');
    }
    for (let i = 0; i < cluster.length; i++) {
        const nearSeat = seats.some(s => cheby(cluster[i], s) <= 1);
        assert.ok(nearSeat, 'cluster tile ' + cluster[i].x + ',' + cluster[i].y + ' is in range 1');
        assert.ok(!roadKeys.has(cluster[i].x + ',' + cluster[i].y), 'cluster tile is not a road');
    }
    const all = templates.fastfillExtensionTiles(20, 20);
    assert.strictEqual(all.length, 60, 'extension cap');
    assert.ok(all.length > cluster.length, 'outer ring adds extensions up to the cap');
    const geomRoads = new Set(geom.roads.map(p => p.x + ',' + p.y));
    const outer = templates.FASTFILL_OUTER_OFFSETS;
    for (let i = 0; i < outer.length; i++) {
        let nearRoad = false;
        for (let dy = -1; dy <= 1 && !nearRoad; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (geomRoads.has((outer[i].x + dx) + ',' + (outer[i].y + dy))) nearRoad = true;
            }
        }
        assert.ok(nearRoad, 'extra ' + outer[i].x + ',' + outer[i].y + ' is road-lined');
        const nearSeat = seats.some(s => cheby(outer[i], s) <= 1);
        assert.ok(!nearSeat, 'extra is unfilled (not a seat neighbor)');
    }
    const hop = templates.fastfillGeomRoadHopMap(geom, 20, 20, 0, 0);
    for (let i = 0; i < all.length; i++) {
        const t = all[i];
        const filled = seats.some(s => cheby(t, {x: 20 + s.x, y: 20 + s.y}) <= 1);
        if (filled) continue;
        assert.ok(templates.fastfillGeomRoadHopOk(t.x, t.y, hop),
            'unfilled extra ' + t.x + ',' + t.y + ' is on a hop-cap stamp road');
    }
    const perRoad = {};
    for (let i = 0; i < outer.length; i++) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const rk = (outer[i].x + dx) + ',' + (outer[i].y + dy);
                if (!geomRoads.has(rk)) continue;
                perRoad[rk] = (perRoad[rk] || 0) + 1;
            }
        }
    }
    const served = Object.keys(perRoad);
    assert.ok(served.length > 0, 'at least one road serves extras');
    for (let i = 0; i < served.length; i++) {
        assert.ok(perRoad[served[i]] <= 8, 'a road stamp serves at most the 8-neighbor field');
    }
    assert.strictEqual(templates.fastfillFillerQuota(1), 0);
    assert.strictEqual(templates.fastfillFillerQuota(2), 2);
    assert.ok(templates.fastfillFillerQuota(3) >= 2);
    assert.strictEqual(templates.fastfillFillerQuota(8), 10);
    assert.ok(templates.fastfillStampFits({get() { return 0; }}, 25, 25));
    assert.ok(!templates.fastfillStampFits({get() { return 0; }}, 8, 8), 'standoff rejects a wall-hugging hub');

    const roadEntry = templates.fastfillTemplate.find(e => e.structureType === 'road');
    for (let i = 0; i < roadEntry.pos.length; i++) {
        const p = roadEntry.pos[i];
        assert.ok(!seats.some(s => s.x === p.x && s.y === p.y), 'template road misses seats');
    }

    const sq = geom.squareLinks;
    assert.strictEqual(Math.max(Math.abs(sq[0].x - sq[1].x), Math.abs(sq[0].y - sq[1].y)), 10,
        'square-center links are 10 apart so a surviving pair recovers the hub');
}

function testStampRecovery() {
    const hub = {x: 16, y: 20};
    const geom = templates.geomFor(0);
    function at(list) {
        return list.map(o => ({x: hub.x + o.x, y: hub.y + o.y}));
    }
    const labs = at(geom.labs);
    const links = at(geom.squareLinks);
    const spawns = at(geom.core.filter(c => c.structureType === 'spawn'))
        .filter(p => Math.max(Math.abs(p.x - hub.x), Math.abs(p.y - hub.y)) > 2);
    assert.ok(spawns.length >= 1, 'a square-corner spawn sits outside nuke range 2');
    assert.ok(labs.every(p => Math.max(Math.abs(p.x - hub.x), Math.abs(p.y - hub.y)) > 2),
        'labs sit outside nuke range 2');
    assert.ok(links.every(p => Math.max(Math.abs(p.x - hub.x), Math.abs(p.y - hub.y)) > 2),
        'square links sit outside nuke range 2');

    function recover(liveLabs, liveLinks, liveSpawns) {
        const labKeys = new Set(liveLabs.map(p => p.x + ',' + p.y));
        const linkKeys = new Set(liveLinks.map(p => p.x + ',' + p.y));
        const spawnKeys = new Set(liveSpawns.map(p => p.x + ',' + p.y));
        for (let rot = 0; rot < 4; rot++) {
            const g = templates.geomFor(rot);
            const spawnOff = g.core.filter(c => c.structureType === 'spawn');
            for (let i = 0; i < liveLinks.length; i++) {
                for (let j = 0; j < g.squareLinks.length; j++) {
                    const hx = liveLinks[i].x - g.squareLinks[j].x;
                    const hy = liveLinks[i].y - g.squareLinks[j].y;
                    let labHits = 0;
                    for (let k = 0; k < g.labs.length; k++) {
                        if (labKeys.has((hx + g.labs[k].x) + ',' + (hy + g.labs[k].y))) labHits++;
                    }
                    let linkHits = 0;
                    for (let k = 0; k < g.squareLinks.length; k++) {
                        if (linkKeys.has((hx + g.squareLinks[k].x) + ',' + (hy + g.squareLinks[k].y))) linkHits++;
                    }
                    let spawnHits = 0;
                    for (let k = 0; k < spawnOff.length; k++) {
                        if (spawnKeys.has((hx + spawnOff[k].x) + ',' + (hy + spawnOff[k].y))) spawnHits++;
                    }
                    if (linkHits >= 2 && labHits >= 6) return {x: hx, y: hy, rot};
                }
            }
        }
        return null;
    }
    const found = recover(labs, links, spawns);
    assert.ok(found, 'surviving square links and labs recover a hub');
    assert.strictEqual(found.x, hub.x);
    assert.strictEqual(found.y, hub.y);
    assert.strictEqual(found.rot, 0);
}

function testCompactStamp() {
    const geom = templates.geomFor(0, 1);
    assert.strictEqual(geom.variant, 1);
    assert.strictEqual(geom.squareLinks.length, 1, 'compact is one square');
    assert.strictEqual(geom.labs.length, 10, 'compact keeps the 10-lab pack');
    assert.strictEqual(geom.core.filter(c => c.structureType === 'spawn').length, 3);
    assert.strictEqual(geom.towers.length, 6);
    const tiles = templates.fastfillExtensionTiles(20, 20, null, 0, null, 1);
    assert.ok(tiles.length >= geom.cluster.length,
        'compact keeps its cluster; skinny rooms fall back to dynamic instead');
    assert.ok(templates.fastfillStampFits(openTerrain(), 20, 20, null, 0, null, true, 1, true));
    assert.ok(!templates.fastfillStampFits(openTerrain(), 6, 6, null, 0, null, true, 1, true),
        'compact still respects standoff');
    const ring = templates.geomFor(0, 2);
    assert.strictEqual(ring.variant, 2);
    assert.strictEqual(ring.squareLinks.length, 0, 'ring has no GT500 square');
    assert.strictEqual(ring.labs.length, 10);
    assert.strictEqual(ring.towers.length, 6);
    assert.ok(templates.fastfillStampFits(openTerrain(), 20, 20, null, 0, null, true, 2, true));
}

function testFitAndFallback() {
    assert.strictEqual(templates.fastfillStampFits(openTerrain(), 20, 20), true);
    assert.strictEqual(templates.fastfillStampFits(openTerrain(), 1, 1), false, 'footprint must sit inside the map');
    const seat = templates.FASTFILL_SEAT_OFFSETS[0];
    const walled = {
        get(x, y) {
            return (x === 20 + seat.x && y === 20 + seat.y) ? 1 : 0;
        },
    };
    assert.strictEqual(templates.fastfillStampFits(walled, 20, 20), false, 'a walled seat rejects the stamp');

    const fresh = emptyRoom();
    const picked = planDoc.selectFreshPlanMode(fresh, {fastfillFits: true, bunkerFits: true});
    assert.strictEqual(picked.mode, 'fastfill');
    assert.strictEqual(picked.fresh, true);

    const bunker = planDoc.selectFreshPlanMode(fresh, {fastfillFits: false, bunkerFits: true});
    assert.strictEqual(bunker.mode, 'bunker');
    assert.strictEqual(bunker.reason, 'fallback-bunker');

    const dynamic = planDoc.selectFreshPlanMode(fresh, {fastfillFits: false, bunkerFits: false});
    assert.strictEqual(dynamic.mode, 'dynamic');
    assert.strictEqual(dynamic.reason, 'fallback-dynamic');
}

function testFrozenRooms() {
    const bootstrap = planDoc.createEmptyPlan();
    const bootRoom = emptyRoom({plan: bootstrap});
    assert.strictEqual(planDoc.roomEligibleForFastfill(bootRoom), true,
        'an empty bootstrap plan is not a committed layout');
    assert.strictEqual(planDoc.selectFreshPlanMode(bootRoom, {fastfillFits: true}).mode, 'fastfill');

    const bunkerPlan = planDoc.createEmptyPlan({mode: 'bunker'});
    bunkerPlan.anchors.hub = {x: 10, y: 12};
    const bunkerRoom = emptyRoom({plan: bunkerPlan, bunkerHub: {x: 10, y: 12}});
    const bunkerChoice = planDoc.selectFreshPlanMode(bunkerRoom, {fastfillFits: true, bunkerFits: false});
    assert.strictEqual(bunkerChoice.mode, 'bunker');
    assert.strictEqual(bunkerChoice.reason, 'frozen');
    assert.strictEqual(bunkerChoice.fresh, false);

    const dynamicPlan = planDoc.createEmptyPlan({mode: 'dynamic'});
    const dynamicRoom = emptyRoom({plan: dynamicPlan, dynamicLayout: true});
    const dynamicChoice = planDoc.selectFreshPlanMode(dynamicRoom, {fastfillFits: true});
    assert.strictEqual(dynamicChoice.mode, 'dynamic');
    assert.strictEqual(dynamicChoice.fresh, false);

    const packed = planDoc.createEmptyPlan();
    packed.layers.extensions.packed = [250];
    assert.strictEqual(planDoc.roomEligibleForFastfill(emptyRoom({plan: packed})), false,
        'packed layers mean the room was already planned');

    assert.strictEqual(planDoc.roomEligibleForFastfill(emptyRoom({bunkerHub: {x: 8, y: 8}})), false);
    assert.strictEqual(planDoc.roomEligibleForFastfill(emptyRoom({dynamicLayout: true})), false);
    assert.strictEqual(planDoc.selectFreshPlanMode({memory: {}, storage: {id: 's'}}, {fastfillFits: true}).mode, 'bunker');
    assert.strictEqual(planDoc.selectFreshPlanMode({memory: {}, terminal: {id: 't'}}, {fastfillFits: true}).fresh, false);
    assert.strictEqual(planDoc.selectFreshPlanMode({memory: {}, spawns: [{id: 'sp'}, {id: 'sp2'}]}, {fastfillFits: true}).fresh, false,
        'two spawns is a developed base');
    assert.strictEqual(planDoc.roomEligibleForFastfill({
        memory: {},
        structures: [{structureType: 'storage', pos: {x: 1, y: 1}}],
    }), false);

    const legacy = emptyRoom({dynamicLayout: true, bunkerHub: {x: 15, y: 15}});
    const migrated = planDoc.migrateFromLegacy(legacy);
    assert.strictEqual(migrated.mode, 'dynamic');
    assert.notStrictEqual(migrated.mode, 'fastfill');

    const storageOnly = emptyRoom({});
    storageOnly.storage = {id: 'store'};
    const fromStorage = planDoc.migrateFromLegacy(storageOnly);
    assert.strictEqual(fromStorage.mode, 'bunker', 'legacy migrate never invents fastfill');
}

function testBootstrapSpawn() {
    const spawn = {id: 'sp', structureType: 'spawn', pos: {x: 30, y: 28}};
    function bootRoom(extra) {
        return Object.assign({
            name: 'E14N28',
            memory: {plan: planDoc.createEmptyPlan()},
            spawns: [spawn],
            structures: [spawn],
        }, extra);
    }

    const lone = bootRoom();
    assert.strictEqual(planDoc.roomEligibleForFastfill(lone), true,
        'a bootstrap room with only its spawn-in spawn is still fastfill-eligible');

    const fast = planDoc.selectFreshPlanMode(lone, {fastfillFits: true, bunkerFits: true});
    assert.strictEqual(fast.mode, 'fastfill');
    assert.strictEqual(fast.fresh, true);

    const bunker = planDoc.selectFreshPlanMode(lone, {fastfillFits: false, bunkerFits: true});
    assert.strictEqual(bunker.mode, 'bunker');
    assert.strictEqual(bunker.reason, 'fallback-bunker');

    const dynamic = planDoc.selectFreshPlanMode(lone, {fastfillFits: false, bunkerFits: false});
    assert.strictEqual(dynamic.mode, 'dynamic');
    assert.strictEqual(dynamic.reason, 'fallback-dynamic');

    const twoSpawns = bootRoom({spawns: [spawn, {id: 'sp2', structureType: 'spawn', pos: {x: 5, y: 5}}]});
    assert.strictEqual(planDoc.roomEligibleForFastfill(twoSpawns), false, 'a second spawn freezes the room');

    const withExt = bootRoom({
        structures: [spawn, {id: 'ex', structureType: 'extension', pos: {x: 31, y: 28}}],
    });
    assert.strictEqual(planDoc.roomEligibleForFastfill(withExt), false, 'built extensions freeze the room');

    const withStorage = bootRoom({storage: {id: 'st', pos: {x: 32, y: 29}}});
    assert.strictEqual(planDoc.roomEligibleForFastfill(withStorage), false, 'storage freezes the room');

    const committedPlan = planDoc.createEmptyPlan({mode: 'bunker'});
    committedPlan.anchors.hub = {x: 31, y: 29};
    const committed = bootRoom({memory: {plan: committedPlan, bunkerHub: {x: 31, y: 29}}});
    assert.strictEqual(planDoc.roomEligibleForFastfill(committed), false,
        'a committed bunker layout is never mass-converted');
    const kept = planDoc.selectFreshPlanMode(committed, {fastfillFits: true, bunkerFits: true});
    assert.strictEqual(kept.mode, 'bunker');
    assert.strictEqual(kept.fresh, false);
}

function testRemigrate() {
    const bunker = emptyRoom({bunkerHub: {x: 11, y: 11}});
    const bunkerPlan = planDoc.createEmptyPlan({mode: 'bunker'});
    bunkerPlan.anchors.hub = {x: 11, y: 11};
    bunker.memory.plan = bunkerPlan;
    const bunkerOut = planDoc.remigratePlan(bunker);
    assert.strictEqual(bunkerOut.mode, 'bunker');
    assert.ok(!bunkerOut.anchors.seats, 'remigrate does not add fastfill seats to a bunker');

    const dynamic = emptyRoom({dynamicLayout: true, bunkerHub: {x: 14, y: 16}});
    const dynamicPlan = planDoc.createEmptyPlan({mode: 'dynamic'});
    dynamicPlan.anchors.hub = {x: 14, y: 16};
    dynamic.memory.plan = dynamicPlan;
    assert.strictEqual(planDoc.remigratePlan(dynamic).mode, 'dynamic');

    const fast = emptyRoom({});
    const fastPlan = planDoc.createEmptyPlan({mode: 'fastfill'});
    fastPlan.anchors.hub = {x: 20, y: 20};
    fastPlan.anchors.seats = [{x: 24, y: 22}, {x: 24, y: 24}, {x: 24, y: 26}, {x: 24, y: 28}];
    fast.memory.plan = fastPlan;
    const fastOut = planDoc.remigratePlan(fast);
    assert.strictEqual(fastOut.mode, 'fastfill', 'an existing fastfill plan stays fastfill');
    assert.strictEqual(fastOut.anchors.seats.length, 4);
    assert.strictEqual(fastOut.anchors.hub.x, 20);
}

function testRampartSeeds() {
    const hubX = 20;
    const hubY = 20;
    const seeds = templates.fastfillProtectSeeds(hubX, hubY);
    const keys = new Set(seeds.map(s => s.x + ',' + s.y));
    assert.ok(keys.has(hubX + ',' + hubY), 'hub is a seed');
    const seats = templates.FASTFILL_SEAT_OFFSETS;
    for (let i = 0; i < seats.length; i++) {
        assert.ok(keys.has((hubX + seats[i].x) + ',' + (hubY + seats[i].y)), 'seat is inside the seal');
    }
    const roads = templates.FASTFILL_ROAD_OFFSETS;
    for (let i = 0; i < roads.length; i++) {
        if (roads[i].group === 'lab') continue;
        assert.ok(keys.has((hubX + roads[i].x) + ',' + (hubY + roads[i].y)), 'road lane is inside the seal');
    }
    const cluster = templates.FASTFILL_CLUSTER_OFFSETS;
    for (let i = 0; i < cluster.length; i++) {
        assert.ok(keys.has((hubX + cluster[i].x) + ',' + (hubY + cluster[i].y)));
    }
    assert.strictEqual(templates.geomFor(0).labs.length, 10, 'stamp still describes a 10-lab pack');
    const goals = [{x: 20, y: 5}, {x: 20, y: 45}];
    assert.ok(templates.fastfillStampTrafficOk(openTerrain(), 20, 20, 0, 0, goals),
        'open terrain keeps an alternate haul path around the stamp');
    const flood = templates.fastfillFloodCut(() => 0, seeds);
    assert.ok(flood.cut.length > 0, 'flood finds a rampart ring');
    assert.ok(!flood.exterior.has(hubX + ',' + hubY), 'the edge flood cannot reach the hub');
    for (let i = 0; i < seeds.length; i++) {
        assert.ok(!flood.exterior.has(seeds[i].x + ',' + seeds[i].y), 'seeds are not exterior');
    }
}

function testFiller() {
    const off = filler.planFastFillerAction({
        x: 10, y: 10, seatX: 24, seatY: 22, energy: 0, free: 200, adjacent: [],
    });
    assert.strictEqual(off.act, 'move');
    assert.strictEqual(off.x, 24);

    const deliver = filler.planFastFillerAction({
        x: 24, y: 22, seatX: 24, seatY: 22, energy: 100, free: 0,
        adjacent: [
            {id: 'ext', type: 'extension', energy: 0, freeEnergy: 50},
            {id: 'sp', type: 'spawn', energy: 0, freeEnergy: 200},
        ],
    });
    assert.strictEqual(deliver.act, 'transfer');
    assert.strictEqual(deliver.id, 'sp', 'a spawn is filled before an extension');

    const extOnly = filler.planFastFillerAction({
        x: 24, y: 22, seatX: 24, seatY: 22, energy: 50, free: 0,
        adjacent: [{id: 'ext', type: 'extension', energy: 0, freeEnergy: 50}],
    });
    assert.strictEqual(extOnly.id, 'ext');

    const pull = filler.planFastFillerAction({
        x: 24, y: 22, seatX: 24, seatY: 22, energy: 0, free: 150,
        adjacent: [
            {id: 'store', type: 'storage', energy: 5000, freeEnergy: 0},
            {id: 'link', type: 'link', energy: 800, freeEnergy: 0},
            {id: 'box', type: 'container', energy: 200, freeEnergy: 0},
        ],
    });
    assert.strictEqual(pull.act, 'withdraw');
    assert.strictEqual(pull.id, 'link', 'link before container before storage');

    const boxNext = filler.planFastFillerAction({
        x: 24, y: 22, seatX: 24, seatY: 22, energy: 0, free: 150,
        adjacent: [
            {id: 'box', type: 'container', energy: 200, freeEnergy: 1800},
            {id: 'link', type: 'link', energy: 0, freeEnergy: 800},
        ],
    });
    assert.strictEqual(boxNext.id, 'box');

    const refill = filler.planFastFillerAction({
        x: 24, y: 22, seatX: 24, seatY: 22, energy: 50, free: 0,
        adjacent: [
            {id: 'box', type: 'container', energy: 200, freeEnergy: 1800},
            {id: 'link', type: 'link', energy: 400, freeEnergy: 0},
        ],
    });
    assert.strictEqual(refill.act, 'transfer');
    assert.strictEqual(refill.id, 'box', 'idle energy refills the container');

    const idle = filler.planFastFillerAction({
        x: 24, y: 22, seatX: 24, seatY: 22, energy: 0, free: 0, adjacent: [],
    });
    assert.strictEqual(idle.act, 'idle');

    assert.deepStrictEqual(filler.fastFillerBody(300), {carry: 2, move: 1});
    assert.deepStrictEqual(filler.fastFillerBody(50), {carry: 1, move: 1});
    assert.strictEqual(filler.fastFillerBody(5000).carry, 2);
    assert.strictEqual(filler.fastFillerBody(5000).move, 1);

    const stranger = {memory: {role: 'hauler'}, pos: {x: 1, y: 1}};
    assert.strictEqual(templates.fastfillSeatPathCost({x: 24, y: 22}, stranger), 255);
    const approaching = {
        memory: {role: 'fastFiller', seat: {x: 24, y: 22}},
        pos: {x: 23, y: 22},
    };
    assert.strictEqual(templates.fastfillSeatPathCost({x: 24, y: 22}, approaching), null);
    assert.strictEqual(templates.fastfillSeatPathCost({x: 24, y: 24}, approaching), 255);
    const seated = {
        memory: {role: 'fastFiller', other: {seatX: 24, seatY: 22}},
        pos: {x: 24, y: 22},
    };
    assert.strictEqual(templates.fastfillSeatPathCost({x: 24, y: 22}, seated), 255);
}

function store(energy, free) {
    const s = {energy: energy};
    s[RESOURCE_ENERGY] = energy;
    s.getFreeCapacity = function () { return free; };
    s.getUsedCapacity = function () { return energy; };
    return s;
}

function testHaulerExclusion() {
    const seats = [{x: 24, y: 22}, {x: 24, y: 24}, {x: 24, y: 26}, {x: 24, y: 28}];
    const structures = [
        {id: 'near', structureType: 'extension', pos: {x: 25, y: 22}},
        {id: 'spawn', structureType: 'spawn', pos: {x: 23, y: 22}},
        {id: 'box', structureType: 'container', pos: {x: 25, y: 23}, store: store(400, 1600)},
        {id: 'link', structureType: 'link', pos: {x: 25, y: 25}, store: store(0, 800)},
        {id: 'far', structureType: 'extension', pos: {x: 40, y: 40}},
        {id: 'hubExt', structureType: 'extension', pos: {x: 10, y: 10}},
    ];
    const hubTile = {x: 10, y: 10};
    const covered = hub.filterStructuresCoveredByHub(structures, hubTile, false, seats);
    const ids = covered.map(s => s.id);
    assert.ok(ids.indexOf('near') === -1, 'ready-seat extension is not hauled');
    assert.ok(ids.indexOf('spawn') === -1, 'ready-seat spawn is not hauled');
    assert.ok(ids.indexOf('box') !== -1, 'the battery container stays a drop');
    assert.ok(ids.indexOf('link') !== -1, 'the battery link stays a drop');
    assert.ok(ids.indexOf('far') !== -1);
    assert.ok(ids.indexOf('hubExt') !== -1, 'hub filter stays off when the manager is absent');

    const both = hub.filterStructuresCoveredByHub(structures, hubTile, true, seats);
    assert.ok(both.map(s => s.id).indexOf('hubExt') === -1, 'hub manager coverage still applies');

    const untouched = hub.filterStructuresCoveredByHub(structures, hubTile, false);
    assert.strictEqual(untouched.length, structures.length, 'no seats leaves the old list alone');

    const emptySeats = hub.filterStructuresCoveredByHub(structures, hubTile, false, []);
    assert.ok(emptySeats.map(s => s.id).indexOf('near') !== -1, 'unready seats keep the extension on the haul list');
    assert.ok(emptySeats.map(s => s.id).indexOf('spawn') !== -1, 'unready seats keep the spawn on the haul list');

    const step = hub.planHaulerFillStep({x: 20, y: 20}, structures, hubTile, false, [], seats);
    assert.notStrictEqual(step.targetId, 'near');
    assert.notStrictEqual(step.targetId, 'spawn');

    const plan = planDoc.createEmptyPlan({mode: 'fastfill'});
    plan.anchors.hub = {x: 20, y: 20};
    plan.anchors.seats = seats;
    plan.anchors.buffers = [
        {x: 25, y: 23, structureType: 'container'},
        {x: 25, y: 27, structureType: 'container'},
        {x: 25, y: 25, structureType: 'link'},
    ];
    function makeRoom(over) {
        Game.time++;
        return Object.assign({
            name: 'W1N1',
            hub: {x: 20, y: 20},
            memory: {plan: plan},
            energyAvailable: 300,
            energyCapacityAvailable: 1300,
            myCreeps: [],
            containers: [structures[2]],
            links: [structures[3]],
            structures: structures,
        }, over);
    }

    const bootstrap = makeRoom();
    const bootIds = hub.haulerEnergyStructures(bootstrap, structures).map(s => s.id);
    assert.ok(bootIds.indexOf('near') !== -1, 'no seated filler: extension stays hauled');
    assert.ok(bootIds.indexOf('spawn') !== -1, 'no seated filler: spawn stays hauled');

    const seatedDry = makeRoom({
        myCreeps: [{
            memory: {role: 'fastFiller'}, pos: {x: 24, y: 22}, spawning: false,
        }],
        containers: [{id: 'box', structureType: 'container', pos: {x: 25, y: 23}, store: store(0, 2000)}],
    });
    const dryIds = hub.haulerEnergyStructures(seatedDry, structures).map(s => s.id);
    assert.ok(dryIds.indexOf('near') !== -1, 'seated filler + empty buffer: extension stays hauled');

    const seatedLive = makeRoom({
        myCreeps: [{
            memory: {role: 'fastFiller'}, pos: {x: 24, y: 22}, spawning: false,
        }],
        containers: [{id: 'box', structureType: 'container', pos: {x: 25, y: 23}, store: store(400, 1600)}],
    });
    const liveIds = hub.haulerEnergyStructures(seatedLive, structures).map(s => s.id);
    assert.ok(liveIds.indexOf('near') === -1, 'seated filler + buffer energy: extension is skipped');
    assert.ok(liveIds.indexOf('spawn') === -1, 'seated filler + buffer energy: spawn is skipped');
    assert.ok(liveIds.indexOf('far') !== -1, 'uncovered extension stays hauled');

    const hungry = makeRoom({
        energyAvailable: 300,
        energyCapacityAvailable: 1300,
        containers: [{id: 'box', structureType: 'container', pos: {x: 25, y: 23}, store: store(0, 2000)}],
        links: [{id: 'link', structureType: 'link', pos: {x: 25, y: 25}, store: store(0, 800)}],
    });
    const buffers = hub.hungryFastfillBuffers(hungry);
    assert.strictEqual(buffers.length, 2, 'hungry containers and battery link are sinks when the bank is short');
    const filled = hub.haulerFillTargets(hungry, []);
    assert.ok(filled.some(s => s.id === 'box'), 'haulers deliver to the fastfill container');
    assert.ok(filled.some(s => s.id === 'link'), 'haulers deliver to the hungry battery link');

    const fullBank = makeRoom({
        energyAvailable: 1300,
        energyCapacityAvailable: 1300,
        containers: [{id: 'box', structureType: 'container', pos: {x: 25, y: 23}, store: store(0, 2000)}],
    });
    assert.strictEqual(hub.hungryFastfillBuffers(fullBank).length, 0,
        'a full spawn bank does not pull storage just to top buffers');
}

function testForceConvert() {
    const bunkerPlan = planDoc.createEmptyPlan({mode: 'bunker'});
    bunkerPlan.anchors.hub = {x: 10, y: 12};
    bunkerPlan.layers.extensions.packed = [250, 251];
    const room = emptyRoom({plan: bunkerPlan, bunkerHub: {x: 10, y: 12}});
    room.storage = {id: 'store', pos: {x: 20, y: 20}, structureType: 'storage'};
    room.spawns = [{id: 'sp', pos: {x: 5, y: 5}, structureType: 'spawn'}];
    room.terminal = {id: 'term', pos: {x: 22, y: 22}, structureType: 'terminal'};
    room.controller = {pos: {x: 40, y: 40}};
    room.containers = [{
        id: 'cc', structureType: 'container', pos: {x: 40, y: 41},
    }];

    assert.strictEqual(planDoc.roomEligibleForFastfill(room), false, 'developed room stays frozen');
    room.memory.forceFastfill = true;
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), true, 'forceFastfill bypasses eligibility');
    assert.strictEqual(planDoc.selectFreshPlanMode(room, {fastfillFits: true}).mode, 'fastfill');

    const converted = planDoc.applyFastfillConvert(room, {x: 10, y: 12});
    assert.strictEqual(converted.mode, 'fastfill');
    assert.strictEqual(converted.anchors.seats.length, 10);
    assert.ok(!converted.layers.extensions.packed, 'packed layers wipe so the stamp replans');
    assert.ok(room.storage && room.spawns.length === 1 && room.terminal, 'live structures are not deleted');
    assert.ok(room.containers[0].id === 'cc', 'controller container stays');

    const offSpawn = room.spawns[0];
    assert.strictEqual(planDoc.shouldKeepEconomyAnchor(room, offSpawn, 'off-plan'), true,
        'last spawn is kept until a stamp spawn exists');
    const spawnOff = templates.geomFor(0).core.find(c => c.structureType === 'spawn');
    room.spawns.push({
        id: 'on',
        pos: {x: 10 + spawnOff.x, y: 12 + spawnOff.y},
        structureType: 'spawn',
    });
    assert.strictEqual(planDoc.shouldKeepEconomyAnchor(room, offSpawn, 'off-plan'), false,
        'an on-plan spawn releases extra off-plan spawns');
    assert.strictEqual(planDoc.shouldKeepEconomyAnchor(room, room.storage, 'off-plan'), true,
        'storage is kept while it is off the new stamp');
    assert.strictEqual(planDoc.shouldKeepEconomyAnchor(room, room.storage, 'fastfill-replace'), false,
        'staged replace may destroy storage to place the stamp tile');
    assert.strictEqual(planDoc.shouldKeepEconomyAnchor(room, room.containers[0], 'wipe'), true,
        'the only controller container is kept');
    assert.strictEqual(planDoc.shouldKeepEconomyAnchor(room, room.containers[0], 'container-dup'), false,
        'duplicate controller containers may still be pruned');
}

function testDualSquareOnlyAndHubCollar() {
    const open = openTerrain();
    const fit = templates.fastfillFitStamp(open, 20, 20);
    assert.ok(fit, 'open terrain fits a stamp');
    assert.strictEqual(fit.variant, 0, 'fresh fit is dual-square only');
    assert.ok(templates.fastfillFit(open).ok, 'open terrain fastfillFit is dual-square');
    const skinny = {
        get(x) {
            return (x < 22 || x > 28) ? 1 : 0;
        },
    };
    assert.ok(!templates.fastfillFit(skinny).ok, 'a 7-wide strip cannot fit both squares');

    const geom = templates.geomFor(0, 0);
    const storage = {x: -1, y: -1};
    const terminal = {x: -1, y: 1};
    for (let i = 0; i < geom.outer.length; i++) {
        const t = geom.outer[i];
        assert.ok(cheby(t, storage) > 1, 'unfilled extra not packed against storage ' + t.x + ',' + t.y);
        assert.ok(cheby(t, terminal) > 1, 'unfilled extra not packed against terminal ' + t.x + ',' + t.y);
    }
    const roadKeys = new Set(geom.roads.map(p => p.x + ',' + p.y));
    const extraRoads = geom.roads.filter(r => r.group === 'extra' || r.group === 'spawnRoad');
    const reached = new Set();
    const q = [];
    for (let i = 0; i < geom.roads.length; i++) {
        const r = geom.roads[i];
        if (cheby(r, storage) !== 1) continue;
        const k = r.x + ',' + r.y;
        if (reached.has(k)) continue;
        reached.add(k);
        q.push(r);
    }
    assert.ok(q.length, 'storage has a road neighbor');
    while (q.length) {
        const t = q.pop();
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const k = (t.x + dx) + ',' + (t.y + dy);
                if (!roadKeys.has(k) || reached.has(k)) continue;
                reached.add(k);
                q.push({x: t.x + dx, y: t.y + dy});
            }
        }
    }
    for (let i = 0; i < extraRoads.length; i++) {
        const r = extraRoads[i];
        assert.ok(reached.has(r.x + ',' + r.y),
            'extra road ' + r.x + ',' + r.y + ' is on the storage road net');
    }
}

function testApronAndHarvestReject() {
    const geom = templates.geomFor(0);
    const roads = new Set(geom.roads.map(p => p.x + ',' + p.y));
    assert.ok(roads.has('0,2'), 'south apron is a stamp through-road');
    assert.ok(templates.fastfillStampHarvestOk({failed: []}));
    assert.ok(templates.fastfillStampHarvestOk({failed: ['exit:1']}), 'exit growth is not a harvest reject');
    assert.ok(!templates.fastfillStampHarvestOk({failed: ['source:0']}), 'a boxed source rejects the stamp');
    assert.ok(!templates.fastfillStampHarvestOk({failed: ['mineral:0', 'exit:3']}));
    assert.ok(!templates.fastfillStampHarvestOk({failed: ['controller']}));
    assert.ok(templates.fastfillStampHarvestOk({
        metrics: [{id: 'source:0', emptyDist: 10, plannedDist: 22}],
    }), 'slack growth still ranks; it does not hard-reject');
    assert.ok(!templates.fastfillStampHarvestOk({
        metrics: [{id: 'source:0', emptyDist: 10, plannedDist: null}],
    }), 'an unreachable source hard-rejects');
}

function testUnfilledAccessAndRelocate() {
    for (let variant = 0; variant < 3; variant++) {
        const geom = templates.geomFor(0, variant);
        const roadKeys = new Set(geom.roads.map(p => p.x + ',' + p.y));
        const reqFit = new Set((geom.requiredFit || []).map(p => p.x + ',' + p.y));
        for (let i = 0; i < geom.roads.length; i++) {
            if (geom.roads[i].group !== 'extra') continue;
            assert.ok(!reqFit.has(geom.roads[i].x + ',' + geom.roads[i].y),
                'extra spur road is not requiredFit v' + variant);
        }
        if (variant !== 0) continue;
        const spawns = geom.core.filter(c => c.structureType === 'spawn');
        assert.ok(spawns.length >= 2, 'stamp has extra spawns v' + variant);
        for (let i = 0; i < spawns.length; i++) {
            const s = spawns[i];
            let near = false;
            for (let dy = -1; dy <= 1 && !near; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    if (roadKeys.has((s.x + dx) + ',' + (s.y + dy))) near = true;
                }
            }
            assert.ok(near, 'spawn ' + s.x + ',' + s.y + ' v' + variant + ' has a road neighbor');
        }
    }
}

function testCollarDefersToBunker() {
    const anchors = require(path.join(__dirname, '../default/modules/roomPlanner/planAnchors.js'));
    global.FIND_SOURCES = 'sources';
    global.LOOK_STRUCTURES = 'structures';
    global.LOOK_CONSTRUCTION_SITES = 'constructionSites';
    global.OK = 0;
    global.MY_USERNAME = 'me';
    global.OwnedStructure = class {};
    global._ = {
        max: function (list, key) {
            let best = null;
            for (let i = 0; i < list.length; i++) {
                if (!best || list[i][key] > best[key]) best = list[i];
            }
            return best;
        },
    };
    global.RoomPosition = function (x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    };
    global.RoomPosition.prototype.lookFor = function () { return []; };

    const hubX = 31;
    const hubY = 29;
    // A bunker tile outside the 4x4 block makes the collar fail the bunker
    // template, while the 4x4 block still passes (dynamic only).
    let wall = null;
    const tpl = templates.bunkerTemplate;
    for (let e = 0; e < tpl.length && !wall; e++) {
        const pos = tpl[e].pos || [];
        for (let i = 0; i < pos.length && !wall; i++) {
            const dx = pos[i].x;
            const dy = pos[i].y;
            const inBlock = dx >= -1 && dx <= 2 && dy >= -2 && dy <= 1;
            if (!inBlock) wall = {x: hubX + dx, y: hubY + dy};
        }
    }
    assert.ok(wall, 'bunker template has a tile outside the 4x4 block');
    const terrain = {
        get(x, y) {
            return (x === wall.x && y === wall.y) ? TERRAIN_MASK_WALL : 0;
        },
    };
    global.Game.map = {getRoomTerrain: function () { return terrain; }, describeExits: function () { return {}; }};
    global.Game.cpu = {getUsed: function () { return 0; }};

    const spawn = Object.assign(new OwnedStructure(), {
        id: 'sp', name: 'Spawn1', my: true, structureType: STRUCTURE_SPAWN, pos: {x: 30, y: 28},
    });
    const room = {
        name: 'E14N28',
        memory: {_ffNone: 1, plan: planDoc.createEmptyPlan()},
        controller: {my: true, level: 2, owner: {username: 'me'}, pos: {x: 45, y: 45}},
        sources: [],
        spawns: [spawn],
        structures: [spawn],
        constructionSites: [],
        towers: [],
        labs: [],
        hostileCreeps: [],
        find: function () { return []; },
    };
    anchors.findHub(room);
    const hub = anchors.resolveHub(room);
    assert.ok(hub, 'a hub was committed');
    assert.ok(!(hub.x === hubX && hub.y === hubY), 'the dynamic-only collar was not committed first');
    assert.ok(!room.memory.dynamicLayout, 'lone spawn + fastfill miss + bunker fits => bunker, not dynamic');
    const plan = room.memory.plan;
    assert.strictEqual(plan && plan.mode, 'bunker');
}

testStamp();
testCompactStamp();
testStampRecovery();
testFitAndFallback();
testFrozenRooms();
testBootstrapSpawn();
testRemigrate();
testRampartSeeds();
testFiller();
testHaulerExclusion();
testForceConvert();
testApronAndHarvestReject();
testUnfilledAccessAndRelocate();
testDualSquareOnlyAndHubCollar();
testCollarDefersToBunker();
console.log('fastfill-layout-harness ok');
