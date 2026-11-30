/*
 * Planner access: a stamp must leave a walk from the core to each source,
 * mineral, controller upgrade tile, and exit. Swamp counts as buildable.
 * No Screeps VM. Run: node test/planner-access-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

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
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;

const access = require(path.join(__dirname, '../default/modules/roomPlanner/planAccess.js'));
const templates = require(path.join(__dirname, '../default/modules/roomPlanner/planTemplates.js'));

function key(x, y) {
    return x + ',' + y;
}

function terrainFrom(fill, walls) {
    const wall = new Set(walls || []);
    return {
        get(x, y) {
            if (wall.has(key(x, y))) return 1;
            return fill;
        },
    };
}

function boxWalls(x0, y0, x1, y1) {
    const walls = [];
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (x < x0 || x > x1 || y < y0 || y > y1) walls.push(key(x, y));
        }
    }
    return walls;
}

function reaches(terrain, hub, blocked, targets) {
    const meta = access.floodMeta(access.coreSeeds(hub, blocked), blocked);
    for (let i = 0; i < targets.length; i++) {
        const tiles = targets[i];
        let hit = false;
        for (let t = 0; t < tiles.length; t++) {
            if (meta.dist[tiles[t].key] != null) {
                hit = true;
                break;
            }
        }
        if (!hit) return false;
    }
    return true;
}

function harvest(x, y) {
    const tiles = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            tiles.push({x: x + dx, y: y + dy, key: key(x + dx, y + dy)});
        }
    }
    return tiles;
}

function testHubCannotSitOnHarvest() {
    const terrain = terrainFrom(0, []);
    const spec = {
        sources: [{x: 11, y: 10}],
        minerals: [{x: 30, y: 30}],
        controller: {x: 20, y: 20},
        exits: {1: true, 3: true, 5: true, 7: true},
    };
    assert.strictEqual(access.stampKeepsAccess(terrain, {x: 10, y: 10}, [], spec), false,
        'hub on the only side of a source is rejected');
    assert.strictEqual(access.hubSitsOnHarvest({x: 30, y: 31}, spec), true, 'mineral ring');
    assert.strictEqual(access.stampKeepsAccess(terrain, {x: 25, y: 25}, [], spec), true,
        'open hub away from the source stays');
}

function testOnlyHarvestTileStaysOpen() {
    const walls = [];
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) walls.push(key(x, y));
    }
    // Corridor from the hub to a source that has a single open neighbor.
    const open = [
        [25, 25], [25, 26], [24, 26], [25, 27], [25, 28], [26, 28], [27, 28],
    ];
    for (let i = 0; i < open.length; i++) {
        const idx = walls.indexOf(key(open[i][0], open[i][1]));
        if (idx >= 0) walls.splice(idx, 1);
    }
    const terrain = terrainFrom(0, walls);
    const spec = {
        sources: [{x: 28, y: 28}],
        minerals: [],
        controller: null,
        exits: {},
    };
    const plug = [{structureType: 'extension', pos: [{x: 2, y: 3}]}]; // (27,28), the only harvest tile
    assert.strictEqual(access.stampKeepsAccess(terrain, {x: 25, y: 25}, plug, spec), false,
        'building on the only harvest tile is rejected');

    const clear = [{structureType: 'extension', pos: [{x: -1, y: 1}]}]; // (24,26), off the corridor
    assert.strictEqual(access.stampKeepsAccess(terrain, {x: 25, y: 25}, clear, spec), true,
        'a side tile may be built when the harvest tile stays open');
    const obstacles = access.obstacleKeys(terrain, {x: 25, y: 25}, clear);
    const plan = access.reservePaths(terrain, {x: 25, y: 25}, obstacles, spec);
    assert.strictEqual(plan.ok, true);
    assert.ok(plan.reserved.has('27,28'), 'the only harvest tile is reserved');

    // Fill every other open tile and the path must still reach the source.
    const blocked = access.wallKeys(terrain, spec);
    obstacles.forEach(function (k) { blocked.add(k); });
    const opens = open.map(function (p) { return key(p[0], p[1]); });
    for (let i = 0; i < opens.length; i++) {
        if (!plan.reserved.has(opens[i])) blocked.add(opens[i]);
    }
    assert.strictEqual(reaches(terrain, {x: 25, y: 25}, blocked, [harvest(28, 28).filter(function (t) {
        return t.key === '27,28';
    })]), true, 'after the fill, the harvest tile is still reachable');
}

function testExitAndUpgrade() {
    const walls = boxWalls(10, 10, 40, 40);
    // South exit corridor, one tile wide, plus a controller tucked in the NW
    // with a single upgrade tile at range 3.
    walls.splice(walls.indexOf('25,40'), 1);
    walls.splice(walls.indexOf('25,41'), 1);
    walls.splice(walls.indexOf('25,49'), 1);
    for (let y = 42; y <= 48; y++) walls.splice(walls.indexOf('25,' + y), 1);
    // Controller at (12,12). Every other tile in range 3 is a wall, so the
    // only upgrade stand is (15,12).
    for (let y = 9; y <= 15; y++) {
        for (let x = 9; x <= 15; x++) {
            if (x === 12 && y === 12) continue;
            if (x === 15 && y === 12) continue;
            walls.push(key(x, y));
        }
    }
    const terrain = terrainFrom(0, walls);
    const spec = {
        sources: [{x: 20, y: 20}],
        minerals: [{x: 30, y: 30}],
        controller: {x: 12, y: 12},
        exits: {5: true},
    };
    const hub = {x: 25, y: 25};
    const plan = access.reservePaths(terrain, hub, new Set(), spec);
    assert.strictEqual(plan.ok, true, 'open room reaches the exit and the upgrade tile');
    assert.ok(plan.reserved.has('15,12'), 'range-3 upgrade tile is reserved');
    assert.ok(plan.reserved.has('25,49'), 'south exit tile is reserved');

    const door = [{structureType: 'extension', pos: [{x: 0, y: 16}]}]; // (25,41)
    assert.strictEqual(access.stampKeepsAccess(terrain, hub, door, spec), false,
        'an extension in the exit corridor is rejected');
}

function testDiagonalSqueeze() {
    const walls = [];
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) walls.push(key(x, y));
    }
    // Hub, then a diagonal step whose both cardinals are walls, then the source.
    const open = [[10, 10], [11, 11], [12, 12]];
    for (let i = 0; i < open.length; i++) {
        const idx = walls.indexOf(key(open[i][0], open[i][1]));
        if (idx >= 0) walls.splice(idx, 1);
    }
    const terrain = terrainFrom(0, walls);
    const spec = {sources: [{x: 13, y: 13}], minerals: [], controller: null, exits: {}};
    assert.strictEqual(access.stampKeepsAccess(terrain, {x: 10, y: 10}, [], spec), false,
        'a diagonal squeeze between two walls is not a path');

    // Open one cardinal beside each diagonal so both steps are legal.
    for (const p of ['11,10', '12,11']) {
        const idx = walls.indexOf(p);
        if (idx >= 0) walls.splice(idx, 1);
    }
    const opened = terrainFrom(0, walls);
    const openedSpec = {sources: spec.sources, minerals: [], controller: null, exits: {}};
    assert.strictEqual(access.stampKeepsAccess(opened, {x: 10, y: 10}, [], openedSpec), true,
        'a diagonal with one open side is walkable');
}

function testRealBunkerKeepsPaths() {
    const terrain = terrainFrom(2, []); // all swamp
    const spec = {
        sources: [{x: 8, y: 8}, {x: 42, y: 12}],
        minerals: [{x: 10, y: 40}],
        controller: {x: 40, y: 40},
        exits: {1: true, 3: true, 5: true, 7: true},
    };
    const hub = {x: 25, y: 25};
    assert.strictEqual(
        access.stampKeepsAccess(terrain, hub, templates.bunkerTemplate, spec),
        true,
        'a bunker on open swamp still reaches sources, mineral, controller, and exits');
    const obstacles = access.obstacleKeys(terrain, hub, templates.bunkerTemplate);
    const plan = access.reservePaths(terrain, hub, obstacles, spec);
    assert.strictEqual(plan.ok, true);

    const blocked = access.wallKeys(terrain, spec);
    obstacles.forEach(function (k) { blocked.add(k); });
    for (let y = 2; y <= 47; y++) {
        for (let x = 2; x <= 47; x++) {
            const k = key(x, y);
            if (!plan.reserved.has(k)) blocked.add(k);
        }
    }
    const groups = plan.groups;
    const targets = groups.map(function (g) { return g.tiles; });
    assert.strictEqual(reaches(terrain, hub, blocked, targets), true,
        'filling every non-reserved tile still leaves the reserved walks');

    const preferred = [];
    const ext = templates.bunkerTemplate.find(function (e) { return e.structureType === 'extension'; });
    for (let i = 0; i < ext.pos.length; i++) {
        preferred.push({x: hub.x + ext.pos[i].x, y: hub.y + ext.pos[i].y});
    }
    const extras = [];
    for (let y = 2; y <= 47; y++) {
        for (let x = 2; x <= 47; x++) extras.push({x, y});
    }
    const placed = access.takeTiles(preferred, extras, plan.reserved, 60);
    assert.strictEqual(placed.length, 60, 'swamp room still receives 60 extensions');
    for (let i = 0; i < placed.length; i++) {
        assert.ok(!plan.reserved.has(key(placed[i].x, placed[i].y)), 'extension misses the reserved path');
    }
}

function testDoorBlockedByBunkerEdge() {
    const walls = [];
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) walls.push(key(x, y));
    }
    // Open rect the bunker sits in, plus a one-tile door on a stamp extension.
    for (let y = 20; y <= 30; y++) {
        for (let x = 20; x <= 29; x++) {
            const idx = walls.indexOf(key(x, y));
            if (idx >= 0) walls.splice(idx, 1);
        }
    }
    for (const p of [[30, 25], [31, 25], [32, 25]]) {
        const idx = walls.indexOf(key(p[0], p[1]));
        if (idx >= 0) walls.splice(idx, 1);
    }
    const terrain = terrainFrom(0, walls);
    const spec = {
        sources: [{x: 33, y: 25}],
        minerals: [],
        controller: {x: 22, y: 22},
        exits: {},
    };
    assert.strictEqual(
        access.stampKeepsAccess(terrain, {x: 25, y: 25}, templates.bunkerTemplate, spec),
        false,
        'bunker edge extension on the only door is rejected');
    assert.strictEqual(
        access.stampKeepsAccess(terrain, {x: 25, y: 25}, templates.coreTemplate, spec),
        true,
        'the smaller core leaves the door open');
}

function testAccessGuard() {
    const walls = [];
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) walls.push(key(x, y));
    }
    const open = [
        [25, 25], [26, 25], [25, 26], [24, 26], [23, 26], [25, 27], [25, 28], [26, 28], [27, 28],
    ];
    for (let i = 0; i < open.length; i++) {
        const idx = walls.indexOf(key(open[i][0], open[i][1]));
        if (idx >= 0) walls.splice(idx, 1);
    }
    const terrain = terrainFrom(0, walls);
    global.Game = global.Game || {};
    Game.map = {getRoomTerrain() { return terrain; }};
    const room = {
        name: 'SIM',
        sources: [{pos: {x: 28, y: 28}}],
        mineral: null,
        controller: null,
        hub: {x: 25, y: 25},
        storage: {pos: {x: 26, y: 25}},
        structures: [],
        constructionSites: [],
    };
    assert.strictEqual(access.accessGuard(room, []), true, 'open corridor keeps source access');
    assert.strictEqual(
        access.accessGuard(room, [{x: 27, y: 28, structureType: 'extension'}]),
        false,
        'an extension on the only harvest tile is rejected');
    assert.strictEqual(
        access.accessGuard(room, [{x: 24, y: 26, structureType: 'extension'}]),
        true,
        'a side tile off the corridor is allowed');
    assert.strictEqual(
        access.accessGuard(room, [{x: 23, y: 26, structureType: 'extension'}]),
        true,
        'a tile off the reserved strip is allowed');
    const stamp = access.stampPlannedTiles({x: 25, y: 25}, [
        {structureType: 'storage', pos: [{x: 1, y: 0}]},
        {structureType: 'extension', pos: [{x: 2, y: 3}]},
    ]);
    assert.strictEqual(stamp.length, 2);
    assert.strictEqual(access.accessGuard(room, stamp), false, 'stamp harvest plug is rejected');

    const pocket = {
        name: 'SIM-POCKET',
        sources: [{pos: {x: 28, y: 28}}],
        mineral: null,
        controller: null,
        hub: {x: 25, y: 25},
        storage: {pos: {x: 26, y: 25}},
        structures: [],
        constructionSites: [],
        getTerrain() { return terrain; },
    };
    assert.strictEqual(
        access.accessGuard(pocket, [{x: 10, y: 10, structureType: 'lab'}]),
        false,
        'a lab boxed by terrain walls is not owner-walkable from the hub');
}

function testSwampTowers() {
    const swamp = terrainFrom(2, []);
    const blocked = new Set();
    const hub = {x: 29, y: 39};
    for (let dy = -5; dy <= 5; dy++) {
        for (let dx = -5; dx <= 5; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) <= 5) blocked.add(key(hub.x + dx, hub.y + dy));
        }
    }
    const towers = access.towerFillTiles(swamp, {
        blocked,
        reserved: new Set(),
        taken: [],
        want: 6,
        center: hub,
    });
    assert.strictEqual(towers.length, 6, 'swamp outside the stamp still yields 6 towers');
    for (let i = 0; i < towers.length; i++) {
        const away = Math.max(Math.abs(towers[i].x - hub.x), Math.abs(towers[i].y - hub.y));
        assert.ok(away <= 8, 'tower stays next to the core, not in a far pocket');
        assert.ok(!blocked.has(key(towers[i].x, towers[i].y)), 'tower is outside the bunker disk');
        assert.ok(swamp.get(towers[i].x, towers[i].y) === 2, 'tower tile is swamp');
        for (let j = i + 1; j < towers.length; j++) {
            const d = Math.max(Math.abs(towers[i].x - towers[j].x), Math.abs(towers[i].y - towers[j].y));
            assert.ok(d >= 2, 'towers keep separation');
        }
    }

    const plains = [[4, 4], [8, 4], [4, 8], [8, 8]];
    const mixed = {
        get(x, y) {
            for (let i = 0; i < plains.length; i++) {
                if (plains[i][0] === x && plains[i][1] === y) return 0;
            }
            return 2;
        },
    };
    const more = access.towerFillTiles(mixed, {
        blocked: new Set(),
        taken: plains.map(function (p) { return {x: p[0], y: p[1]}; }),
        want: 6,
        center: {x: 6, y: 6},
    });
    assert.strictEqual(more.length, 2, 'two more towers after four plains are already taken');
    for (let i = 0; i < more.length; i++) {
        assert.strictEqual(mixed.get(more[i].x, more[i].y), 2, 'the extra towers sit on swamp');
    }
}

function testHarvestWallRoads() {
    const walls = [];
    // 3x3 wall island around a mineral, plains everywhere else.
    for (let y = 10; y <= 12; y++) {
        for (let x = 10; x <= 12; x++) walls.push(key(x, y));
    }
    const terrain = terrainFrom(0, walls);
    global.Game = global.Game || {};
    Game.map = {getRoomTerrain() { return terrain; }};
    const room = {
        name: 'SIM',
        sources: [],
        mineral: {pos: {x: 11, y: 11}},
        structures: [],
        constructionSites: [],
        getTerrain() { return terrain; },
    };
    const tiles = access.harvestWallRoads(room);
    assert.ok(tiles.length >= 1, 'a 3x3 wall mineral still gets a harvest road');
    for (let i = 0; i < tiles.length; i++) {
        const d = Math.max(Math.abs(tiles[i].x - 11), Math.abs(tiles[i].y - 11));
        assert.ok(d === 1, 'the harvest road sits on a wall adjacent to the mineral');
        assert.strictEqual(terrain.get(tiles[i].x, tiles[i].y), 1);
    }
}

function main() {
    testHubCannotSitOnHarvest();
    testOnlyHarvestTileStaysOpen();
    testExitAndUpgrade();
    testDiagonalSqueeze();
    testRealBunkerKeepsPaths();
    testDoorBlockedByBunkerEdge();
    testAccessGuard();
    testSwampTowers();
    testHarvestWallRoads();
    console.log('planner-access-harness: ok');
}

main();
