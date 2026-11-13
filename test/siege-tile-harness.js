/*
 * Attack-tile planner, heal cap, and the step-back order.
 * Run: node test/siege-tile-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const tile = require(path.join(__dirname, '../default/modules/siegeTile.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testDamageAndRetreat() {
    assert(tile.towerHit(5, 600) === 600, 'a tower is full power at range 5');
    assert(tile.towerHit(20, 600) === 150, 'a tower falls to 150 at range 20');
    assert(tile.footprintDamage(2, 20, [{x: 40, y: 10, mult: 1}]) < 300, 'a far 2×2 is a cold tile');
    const west = tile.retreatOf(2, 20);
    assert(west.ret === 'w' && west.dx === -1, 'the west edge retreats west, got ' + west.ret);
    const south = tile.retreatOf(25, 46);
    assert(south.ret === 's' && south.dy === 1, 'the south edge retreats south, got ' + south.ret);
}

function testPlan() {
    const ramparts = [{x: 1, y: 20}, {x: 47, y: 10}];
    const anchors = tile.anchorsFromRamparts(ramparts);
    assert(anchors.length === 2, 'only the outer ramparts become anchors, got ' + anchors.length);
    const towers = [{x: 46, y: 10, mult: 1}, {x: 46, y: 12, mult: 1}];
    const plan = tile.planWorkTile({towers: towers, anchors: anchors, hps: 1000, margin: 0.8});
    assert(plan && plan.x < 10, 'the quad picks the cold outer tile, got ' + JSON.stringify(plan));
    assert(plan.dmg <= 800, 'the tile stays under heal × 0.8, got ' + plan.dmg);
    assert(plan.ret === 'w', 'the cold tile retreats west');

    const again = tile.planWorkTile({
        towers: towers, anchors: anchors, hps: 1000, margin: tile.marginFor(1), avoid: {'2,20': 1},
    });
    assert(again && (again.x !== 2 || again.y !== 20), 'a wiped tile is not reused, got ' + JSON.stringify(again));
    assert(tile.marginFor(0) === 0.8 && tile.marginFor(1) === 0.7 && tile.marginFor(9) === 0.5, 'the cap tightens after losses and floors at 0.5');
}

function testInteriorAndRetreat() {
    const outer = [{x: 1, y: 20}, {x: 25, y: 25}];
    assert(tile.anchorsFromRamparts(outer).length === 1, 'an interior rampart is not an anchor by itself');
    const open = function () { return true; };
    const anchors = tile.anchorsFromRamparts([], {
        structures: [{x: 25, y: 25, kind: 'tower'}],
        walkable: open,
    });
    assert(anchors.length > 0, 'an interior tower gets a flush 2×2, got ' + anchors.length);
    for (let i = 0; i < anchors.length; i++) {
        const spot = anchors[i];
        const covers = spot.x <= 25 && 25 <= spot.x + 1 && spot.y <= 25 && 25 <= spot.y + 1;
        assert(!covers, 'the 2×2 does not stand on the tower');
        let touches = false;
        for (let t = 0; t < 4; t++) {
            const x = spot.x + (t & 1);
            const y = spot.y + (t >> 1);
            const dx = x > 25 ? x - 25 : 25 - x;
            const dy = y > 25 ? y - 25 : 25 - y;
            if ((dx > dy ? dx : dy) <= 1) touches = true;
        }
        assert(touches, 'the 2×2 is flush to the tower');
    }
    const blocked = tile.anchorsFromRamparts([], {
        structures: [{x: 30, y: 30, kind: 'spawn'}],
        walkable: function () { return false; },
    });
    assert(blocked.length === 0, 'a 2×2 that cannot walk is dropped');
    const exit = tile.retreatStep(1, 20, {dx: -1, dy: 0});
    assert(exit && exit.x === 0 && exit.y === 20, 'retreat steps onto the exit tile, got ' + JSON.stringify(exit));
    assert(tile.retreatStep(0, 20, {dx: -1, dy: 0}) === null, 'past the exit the caller heads for the setup pad');
}

function testStep() {
    assert(tile.stepOrder(true, 0) === 'back', 'too much incoming steps back');
    assert(tile.stepOrder(false, 4) === 'in', 'a cool squad walks to the tile');
    assert(tile.stepOrder(false, 0) === 'work', 'on the tile it dismantles');
}

function testStick() {
    const open = function () { return true; };
    const fromExt = {x: 12, y: 12};
    const base = [
        {id: 'tower', x: 30, y: 30, kind: 'tower', rampartHits: 10000, hits: 3000},
        {id: 'ext', x: 12, y: 12, kind: 'extension', rampartHits: 0, hits: 1000},
    ];
    const ranked = tile.rankFlushTargets(base, open, [], fromExt, {});
    assert(ranked[0] && ranked[0].id === 'tower', 'an exposed tower beats a closer extension, got ' + (ranked[0] && ranked[0].id));
    const none = tile.rankFlushTargets(
        [{id: 'box', x: 10, y: 10, kind: 'spawn', rampartHits: 0, hits: 1000}],
        function () { return false; }, [], null, {}
    );
    assert(none.length === 0, 'a structure with no flush 2×2 is not a target');
    const hard = tile.rankFlushTargets([
        {id: 'term', x: 20, y: 20, kind: 'terminal', rampartHits: tile.SOFT_HITS + 1, hits: 1000},
        {id: 'tower', x: 30, y: 30, kind: 'tower', rampartHits: 1000, hits: 3000},
        {id: 'spawn', x: 15, y: 15, kind: 'spawn', rampartHits: 5000000, hits: 5000},
    ], open, [], null, {});
    assert(hard[0] && hard[0].id === 'tower', 'a thick terminal is not soft, so the exposed tower wins');
    assert(hard[1] && hard[1].id === 'spawn', 'a spawn comes before other structures');
    assert(hard[2] && hard[2].id === 'term', 'a hard terminal waits behind spawns');
    const pair = tile.rankFlushTargets([
        {id: 'fresh', x: 10, y: 10, kind: 'tower', rampartHits: 100000, hits: 3000},
        {id: 'cut', x: 40, y: 40, kind: 'tower', rampartHits: 5000, hits: 3000},
    ], open, [], {x: 10, y: 10}, {});
    assert(pair[0] && pair[0].id === 'cut', 'the half-dead rampart is finished first');

    const withTerm = tile.rankFlushTargets(base.concat([
        {id: 'term', x: 25, y: 25, kind: 'terminal', rampartHits: 0, hits: 500},
    ]), open, [], fromExt, {});
    assert(withTerm[0] && withTerm[0].id === 'term', 'a fresh pick prefers the soft terminal');
    const towerRow = ranked[0];
    const cool = {
        prevTileOk: true, incoming: 100, heal: 2000, margin: 0.8, now: 50,
    };
    const held = tile.chooseStick(
        {id: 'tower', tx: towerRow.tx, ty: towerRow.ty, hot: 0}, withTerm, cool
    );
    assert(held && held.id === 'tower', 'a sticky tower is not dropped for a new terminal');
    const started = tile.chooseStick(
        {id: 'tower', tx: towerRow.tx, ty: towerRow.ty, hot: 0}, withTerm,
        {prevTileOk: true, incoming: 5000, heal: 1000, margin: 0.8, now: 50}
    );
    assert(started && started.id === 'tower' && started.hot === 50, 'the first hot tick starts the cooldown, got ' + JSON.stringify(started));
    const mid = tile.chooseStick(
        {id: 'tower', tx: towerRow.tx, ty: towerRow.ty, hot: 50}, withTerm,
        {prevTileOk: true, incoming: 5000, heal: 1000, margin: 0.8, now: 59}
    );
    assert(mid && mid.id === 'tower', 'nine ticks of heat still holds the tower');
    const dropped = tile.chooseStick(
        {id: 'tower', tx: towerRow.tx, ty: towerRow.ty, hot: 40}, withTerm,
        {prevTileOk: true, incoming: 5000, heal: 1000, margin: 0.8, now: 50}
    );
    assert(dropped && dropped.id === 'term', 'after the cooldown the hot tile gives way, got ' + (dropped && dropped.id));
    const dead = tile.chooseStick(
        {id: 'gone', tx: 1, ty: 1, hot: 0}, withTerm,
        {prevTileOk: false, incoming: 0, heal: 2000, margin: 0.8, now: 50}
    );
    assert(dead && dead.id === 'term', 'a dead structure is replaced by the best flush target');
    const avoided = tile.rankFlushTargets(base, open, [], fromExt, {});
    const side = avoided[0];
    const otherSide = tile.rankFlushTargets(base, open, [], fromExt, {[side.tx + ',' + side.ty]: 1});
    const stillTower = otherSide.filter(function (row) { return row.id === 'tower'; })[0];
    assert(stillTower && (stillTower.tx !== side.tx || stillTower.ty !== side.ty),
        'a fizzled side leaves another flush approach');
}

function testRememberStick() {
    const savedGame = global.Game;
    const savedMemory = global.Memory;
    global.TERRAIN_MASK_WALL = global.TERRAIN_MASK_WALL || 1;
    global.Game = {
        time: 1000,
        rooms: {},
        map: {getRoomTerrain: function () { return {get: function () { return 0; }}; }},
    };
    global.Memory = {targetRooms: {W1N1: {type: 'roomDenial'}}};
    const pos = function (x, y) { return {x: x, y: y}; };
    global.Game.rooms.W1N1 = {
        name: 'W1N1',
        towers: [{pos: pos(45, 10), my: false}],
        ramparts: [],
        structures: [
            {id: 'term', structureType: 'terminal', pos: pos(20, 20), hits: 1000, my: false, owner: {username: 'enemy'}},
            {id: 'ext', structureType: 'extension', pos: pos(12, 12), hits: 800, my: false, owner: {username: 'enemy'}},
            {id: 'tw', structureType: 'tower', pos: pos(45, 10), hits: 3000, my: false, owner: {username: 'enemy'}},
        ],
        getTerrain: function () { return {get: function () { return 0; }}; },
    };
    const first = tile.remember('W1N1', 2000, {engage: true, fromX: 12, fromY: 12, creepDamage: function () { return 0; }});
    const stick = global.Memory.targetRooms.W1N1.stick;
    assert(stick && stick.id === 'term', 'the work tile is the soft terminal, got ' + (stick && stick.id));
    assert(first && first.x === stick.tx && first.y === stick.ty, 'the flush tile is the published objective');
    let touches = false;
    let covers = false;
    for (let t = 0; t < 4; t++) {
        const x = first.x + (t & 1);
        const y = first.y + (t >> 1);
        if (x === 20 && y === 20) covers = true;
        const dx = x > 20 ? x - 20 : 20 - x;
        const dy = y > 20 ? y - 20 : 20 - y;
        if ((dx > dy ? dx : dy) <= 1) touches = true;
    }
    assert(touches && !covers, 'the objective 2×2 is flush to the terminal and not on it');
    global.Game.time = 1001;
    const again = tile.remember('W1N1', 2000, {engage: true, fromX: 12, fromY: 12, creepDamage: function () { return 0; }});
    assert(again && global.Memory.targetRooms.W1N1.stick.id === 'term', 'a closer extension does not steal the terminal');
    global.Game.time = 1100;
    tile.remember('W1N1', 1000, {engage: true, fromX: 12, fromY: 12, creepDamage: function () { return 5000; }});
    assert(global.Memory.targetRooms.W1N1.stick.id === 'term', 'the first hot tick keeps the terminal');
    assert(global.Memory.targetRooms.W1N1.stick.hot === 1100, 'the hot tick is stored');
    global.Game.time = 1110;
    tile.remember('W1N1', 1000, {engage: true, fromX: 12, fromY: 12, creepDamage: function () { return 5000; }});
    assert(global.Memory.targetRooms.W1N1.stick.id !== 'term', 'ten hot ticks retarget, got ' + global.Memory.targetRooms.W1N1.stick.id);
    const op = global.Memory.targetRooms.W1N1;
    tile.noteFizzle({operation: 'roomDenial', destination: 'W1N1'}, {roomName: 'W1N1'});
    assert(!op.stick && !op.workTile, 'a fizzle drops the sticky structure and its tile');
    global.Game = savedGame;
    global.Memory = savedMemory;
}

function testWiring() {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const role = read('default/roles/role.longbowSquad.js');
    assert(role.indexOf('stepSiegePlan') !== -1 && role.indexOf('_siegeOldTank') !== -1, 'the freeze returns call the step-back loop');
    assert(role.indexOf('followWorkTile') !== -1 && role.indexOf('stepBackAlongRetreat') !== -1,
        'the packed quad paths to the work tile and retreats toward the setup pad');
    assert(role.indexOf('holdSiegeStick') !== -1, 'the quad sticks the shot to the flush structure');
    assert(role.indexOf('hostileThreats') !== -1, 'retreats and heals use the local creep model');
    assert(role.indexOf('allocateGroupHeal') !== -1, 'destination heals use the group allocator');
    const squad = read('default/modules/pathFinder/pathSquad.js');
    assert(squad.indexOf('nextStepBlocked') !== -1, 'squadMove forecasts the next step');
    const boosts = read('default/modules/bodies/bodySiegeBoosts.js');
    assert(boosts.indexOf('stepExceedsHeal') !== -1, 'the step gate uses tough-adjusted damage');
    assert(boosts.indexOf('damageFor') !== -1, 'heal sizing reads the planned tile');
    const log = read('default/modules/siegeLog.js');
    assert(log.indexOf('noteTile') !== -1, 'segment 32 records the tile');
    const dead = read('default/modules/module.cleanup.js');
    assert(dead.indexOf('noteFizzle') !== -1, 'a death in the target drops that tile');
}

testDamageAndRetreat();
testPlan();
testInteriorAndRetreat();
testStep();
testStick();
testRememberStick();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege tile ok');
