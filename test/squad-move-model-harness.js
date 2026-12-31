/*
 * One square-step model: formed all-move or all-hold, exit roll, catch-up.
 * A straggler is never latched off an exit that leads to its mates.
 * Run: node test/squad-move-model-harness.js
 */
'use strict';
const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

function boot() {
    engine.resetHeap();
    global.OK = 0;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    global.FIND_CREEPS = 101;
    global.FIND_STRUCTURES = 1;
    global.FIND_CONSTRUCTION_SITES = 111;
    global.Memory = {};
    global.Game = {
        time: 1,
        rooms: {},
        map: {getRoomTerrain: function () { return {get: function () { return 0; }}; }},
    };
}

function make(spec) {
    return {
        id: spec.name,
        name: spec.name,
        hits: 1000,
        hitsMax: 1000,
        fatigue: spec.fatigue || 0,
        body: spec.body || [
            {type: 'move', hits: 100}, {type: 'move', hits: 100}, {type: 'move', hits: 100}, {type: 'move', hits: 100},
            {type: 'ranged_attack', hits: 100}, {type: 'heal', hits: 100},
        ],
        spawning: false,
        memory: {
            leader: !!spec.leader,
            destination: spec.dest || 'W0N3',
            colony: spec.colony || 'W0N1',
            grouped: true,
            sq: spec.sq || {},
            misc: spec.misc || {formColony: spec.colony || 'W0N1', waitFor: 4, sealed: true},
        },
        pos: {x: spec.x, y: spec.y, roomName: spec.room},
        move: function (dir) { this._dir = dir; this._reason = this._moveReason; return 0; },
        hasActiveBodyparts: function () { return true; },
    };
}

function apply(c) {
    const dir = c._dir || 0;
    if (!dir || c.fatigue > 0) return;
    const x = c.pos.x + DX[dir];
    const y = c.pos.y + DY[dir];
    const room = c.pos.roomName;
    if (room === 'W0N1' && y <= 0) { c.pos.roomName = 'W0N2'; c.pos.x = x; c.pos.y = 49; return; }
    if (room === 'W0N2' && y >= 49) { c.pos.roomName = 'W0N1'; c.pos.x = x; c.pos.y = 0; return; }
    if (room === 'W0N2' && y <= 0) { c.pos.roomName = 'W0N3'; c.pos.x = x; c.pos.y = 49; return; }
    if (room === 'W0N3' && y >= 49) { c.pos.roomName = 'W0N2'; c.pos.x = x; c.pos.y = 0; return; }
    if (room === 'W0N3' && y <= 0) { c.pos.roomName = 'W0N4'; c.pos.x = x; c.pos.y = 49; return; }
    if (x < 0 || y < 0 || x > 49 || y > 49) return;
    c.pos.x = x;
    c.pos.y = y;
}

function runTick(role, creeps, extras) {
    const all = creeps.concat(extras || []);
    for (let i = 0; i < all.length; i++) {
        all[i]._movedThisTick = 0;
        all[i]._dir = 0;
        all[i]._reason = '';
        all[i].room = {
            name: all[i].pos.roomName,
            find: function (t) {
                if (t === global.FIND_CREEPS) {
                    return all.filter(function (c) { return c.pos.roomName === all[i].pos.roomName; });
                }
                return [];
            },
        };
    }
    Game.rooms = {};
    for (let i = 0; i < all.length; i++) {
        const rn = all[i].pos.roomName;
        if (!Game.rooms[rn]) {
            Game.rooms[rn] = {
                find: function (t) {
                    if (t === global.FIND_CREEPS) {
                        return all.filter(function (c) { return c.pos.roomName === rn; });
                    }
                    return [];
                },
            };
        }
    }
    engine.run(role);
    for (let i = 0; i < creeps.length; i++) apply(creeps[i]);
    Game.time++;
}

// A lone straggler in W0N1 walks north through the exit while its three
// mates wait in W0N2. run() used to rewrite that step to inland 'latch'.
function testStragglerNeverLatched() {
    boot();
    const creeps = [
        make({name: 'lsqA0', x: 24, y: 46, room: 'W0N2', leader: true, dest: 'W0N3', colony: 'W0N1'}),
        make({name: 'lsqA1', x: 25, y: 46, room: 'W0N2', dest: 'W0N3', colony: 'W0N1'}),
        make({name: 'lsqA2', x: 24, y: 47, room: 'W0N2', dest: 'W0N3', colony: 'W0N1'}),
        make({name: 'lsqA3', x: 25, y: 4, room: 'W0N1', dest: 'W0N3', colony: 'W0N1'}),
    ];
    const role = {
        creep: creeps[0],
        squadForWave: function () { return creeps; },
        isSquadCommitted: function () { return true; },
    };
    let crossed = -1;
    let latched = false;
    for (let t = 1; t <= 12; t++) {
        for (let i = 0; i < creeps.length; i++) creeps[i]._dir = 0;
        runTick(role, creeps);
        const stray = creeps[3];
        if (stray._reason === 'latch' || stray._dir === 5) latched = true;
        if (stray.pos.roomName === 'W0N1' && stray.pos.y <= 4) {
            assert(stray._dir === 1 || stray.pos.roomName === 'W0N2',
                't' + t + ' straggler keeps walking north, dir=' + stray._dir
                + ' reason=' + stray._reason + ' at ' + stray.pos.roomName + ':' + stray.pos.x + ',' + stray.pos.y);
        }
        if (stray.pos.roomName === 'W0N2' && crossed < 0) crossed = t;
        if (crossed > 0) break;
    }
    assert(!latched, 'the straggler was never rewritten inland off the exit');
    assert(crossed > 0 && crossed <= 6, 'the straggler crosses into the mates\' room by t6, got t' + crossed
        + ' at ' + creeps[3].pos.roomName + ':' + creeps[3].pos.x + ',' + creeps[3].pos.y);
}

// Formed 2x2 one tile back from a 2-wide door: all four move every tick of
// the roll. Front onto the exit, back up; next tick back crosses, front inland.
function testAlignedCrossAllMove() {
    boot();
    const members = [
        {name: 'A0', x: 25, y: 1, room: 'W0N1', leader: true},
        {name: 'A1', x: 26, y: 1, room: 'W0N1'},
        {name: 'A2', x: 25, y: 2, room: 'W0N1'},
        {name: 'A3', x: 26, y: 2, room: 'W0N1'},
    ];
    function applyNorth(list, intents) {
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            const dir = intents[m.name] && intents[m.name].dir || 0;
            assert(dir, m.name + ' keeps moving, got ' + JSON.stringify(intents[m.name]));
            let x = m.x + DX[dir];
            let y = m.y + DY[dir];
            if (m.room === 'W0N1' && y <= 0) { m.room = 'W0N2'; m.y = 49; m.x = x; continue; }
            m.x = x;
            m.y = y;
        }
    }
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4};
    const first = engine.plan({
        members: members, time: 1, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
    });
    applyNorth(members, first.intents);
    sq = first.sq;
    const front = members.filter(function (m) { return m.room === 'W0N2'; });
    const back = members.filter(function (m) { return m.room === 'W0N1'; });
    assert(front.length === 2 && back.length === 2, 'tick 1 transfers the front pair, ' + JSON.stringify(members));
    const second = engine.plan({
        members: members, time: 2, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
    });
    applyNorth(members, second.intents);
    assert(members.every(function (m) { return m.room === 'W0N2'; }),
        'tick 2 the back pair crosses, ' + JSON.stringify(members));
    const third = engine.plan({
        members: members, time: 3, sq: second.sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
    });
    applyNorth(members, third.intents);
    assert(engine.isSquare(members) && members.every(function (m) { return m.y !== 0 && m.y !== 49; }),
        'tick 3 restores an inland 2x2, ' + JSON.stringify(members));
}

// One body of a formed square is tired (swamp). The other three wait.
function testSwampThreeWait() {
    boot();
    const members = [
        {name: 'A0', x: 20, y: 20, room: 'W0N1', leader: true, fatigue: 0},
        {name: 'A1', x: 21, y: 20, room: 'W0N1', fatigue: 0},
        {name: 'A2', x: 20, y: 21, room: 'W0N1', fatigue: 230},
        {name: 'A3', x: 21, y: 21, room: 'W0N1', fatigue: 0},
    ];
    const planned = engine.plan({
        members: members, time: 5,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: engine.openCost(null), facing: 0,
    });
    const dirs = ['A0', 'A1', 'A2', 'A3'].map(function (n) {
        return planned.intents[n] && planned.intents[n].dir || 0;
    });
    assert(dirs.every(function (d) { return !d; }),
        'a tired body holds the whole square, got ' + dirs.join(','));
}

// Own haulers on the approach and on the landing tiles are shove-able:
// the square still chooses the through-step, then holds this tick if the
// landing is occupied.
function testOwnHaulersPassable() {
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    const mk = function (id, x, y, role) {
        return {
            id: id, name: id, my: true, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: 0,
            memory: {role: role}, hasActiveBodyparts: function () { return true; },
            move: function () { return 0; },
        };
    };
    const own = [
        mk('h1', 34, 8, 'remoteHauler'),
        mk('h2', 35, 9, 'remoteHauler'),
        mk('land', 34, 9, 'hauler'),
    ];
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.Game = {
        time: 1,
        map: {getRoomTerrain: function () {
            return {get: function (x, y) {
                return wallCh.indexOf((rows[y] || '')[x] || 'X') >= 0 ? 1 : 0;
            }};
        }},
        rooms: {W0N1: {find: function (t) { return t === global.FIND_CREEPS ? own : []; }}},
    };
    const goal = {x: 26, y: 0, range: 0};
    const soft = engine.costFor('W0N1', {}, {ownPass: true});
    const hard = engine.costFor('W0N1', {});
    const through = engine.squareTravelDir(33, 9, goal, soft, 0);
    assert(through > 0, 'approach with shove-able haulers still has a square step, got ' + through);
    assert(engine.squareTravelDir(33, 9, goal, hard, 0) !== through
        || hard(34, 8) >= engine.BLOCKED,
        'hard cost still treats those haulers as obstacles');
    const landSoft = soft(34, 9);
    const landHard = hard(34, 9);
    assert(landSoft < engine.BLOCKED, 'a hauler on the landing is passable under ownPass');
    assert(landHard >= engine.BLOCKED, 'the same hauler is an obstacle on the hard grid');
    delete global.Game;
}

// Compass hop north from (25,16) walks into the wall at (25,15) and
// issueOne drops the blocked step, stalling the straggler. Engine catch-up
// must path around that tile. Room transfers are explicit: W0N2→W0N3→W0N4.
function testWallTileStragglerCatchup() {
    boot();
    Game.map.getRoomTerrain = function (name) {
        return {
            get: function (x, y) {
                if (name === 'W0N2' && x === 25 && y === 15) return 1;
                return 0;
            },
        };
    };
    const creeps = [
        make({name: 'lsqW0', x: 24, y: 20, room: 'W0N4', leader: true, dest: 'W0N4', colony: 'W0N1'}),
        make({name: 'lsqW1', x: 25, y: 20, room: 'W0N4', dest: 'W0N4', colony: 'W0N1'}),
        make({name: 'lsqW2', x: 24, y: 21, room: 'W0N4', dest: 'W0N4', colony: 'W0N1'}),
        make({name: 'lsqW3', x: 25, y: 16, room: 'W0N2', dest: 'W0N4', colony: 'W0N1'}),
    ];
    const role = {
        creep: creeps[0],
        squadForWave: function () { return creeps; },
        isSquadCommitted: function () { return true; },
    };
    const stray = creeps[3];
    runTick(role, creeps);
    assert(stray._dir !== 1, 'first catch-up step does not walk into the wall, dir=' + stray._dir);
    assert(stray._dir, 'the blocked straggler still gets a pathing step, dir=' + stray._dir
        + ' reason=' + stray._reason);
    assert(!(stray.pos.x === 25 && stray.pos.y === 16),
        'the straggler leaves the tile in front of the wall, now '
        + stray.pos.roomName + ':' + stray.pos.x + ',' + stray.pos.y);
    let left = -1;
    for (let t = 2; t <= 40; t++) {
        runTick(role, creeps);
        assert(!(stray.pos.roomName === 'W0N2' && stray.pos.x === 25 && stray.pos.y === 15),
            't' + t + ' the straggler does not stand on the wall tile');
        if (stray.pos.roomName !== 'W0N2' && left < 0) left = t;
        if (left > 0) break;
    }
    assert(left > 0, 'the straggler leaves W0N2 around the wall by t40, got '
        + stray.pos.roomName + ':' + stray.pos.x + ',' + stray.pos.y + ' dir=' + stray._dir);
}

// Duos never enter squadStep catch-up (length !== 4). bringIn used to
// compass-hop the straggler into the same wall and stall. Same terrain
// as the quad case, two bodies, engine.run.
function testDuoWallTileStragglerCatchup() {
    boot();
    Game.map.getRoomTerrain = function (name) {
        return {
            get: function (x, y) {
                if (name === 'W0N2' && x === 25 && y === 15) return 1;
                return 0;
            },
        };
    };
    const creeps = [
        make({name: 'lsqD0', x: 24, y: 20, room: 'W0N4', leader: true, dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
        make({name: 'lsqD1', x: 25, y: 16, room: 'W0N2', dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
    ];
    const role = {
        creep: creeps[0],
        squadForWave: function () { return creeps; },
        isSquadCommitted: function () { return true; },
    };
    const stray = creeps[1];
    runTick(role, creeps);
    assert(stray._dir !== 1, 'duo first catch-up step does not walk into the wall, dir=' + stray._dir);
    assert(stray._dir, 'the blocked duo straggler still gets a pathing step, dir=' + stray._dir
        + ' reason=' + stray._reason);
    assert(!(stray.pos.x === 25 && stray.pos.y === 16),
        'the duo straggler leaves the tile in front of the wall, now '
        + stray.pos.roomName + ':' + stray.pos.x + ',' + stray.pos.y);
    let left = -1;
    for (let t = 2; t <= 40; t++) {
        runTick(role, creeps);
        assert(!(stray.pos.roomName === 'W0N2' && stray.pos.x === 25 && stray.pos.y === 15),
            't' + t + ' the duo straggler does not stand on the wall tile');
        if (stray.pos.roomName !== 'W0N2' && left < 0) left = t;
        if (left > 0) break;
    }
    assert(left > 0, 'the duo straggler leaves W0N2 around the wall by t40, got '
        + stray.pos.roomName + ':' + stray.pos.x + ',' + stray.pos.y + ' dir=' + stray._dir);
}

// U-shaped walls opening south. Compass north is blocked; the detour
// steps south. After that step the compass tile is open again, and a
// greedy hop walks back into the pocket. Follow the cached path out.
function testConcaveDetourCatchup() {
    boot();
    Game.map.getRoomTerrain = function (name) {
        return {
            get: function (x, y) {
                if (name !== 'W0N2') return 0;
                if (y === 13 && x >= 23 && x <= 27) return 1;
                if ((x === 23 || x === 27) && y >= 14 && y <= 16) return 1;
                return 0;
            },
        };
    };
    const creeps = [
        make({name: 'lsqU0', x: 24, y: 20, room: 'W0N4', leader: true, dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
        make({name: 'lsqU1', x: 25, y: 14, room: 'W0N2', dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
    ];
    const role = {
        creep: creeps[0],
        squadForWave: function () { return creeps; },
        isSquadCommitted: function () { return true; },
    };
    const stray = creeps[1];
    runTick(role, creeps);
    assert(stray._dir !== 1, 'concave catch-up does not walk north into the U, dir=' + stray._dir);
    assert(stray._dir, 'concave catch-up still issues a step, dir=' + stray._dir);
    let out = -1;
    for (let t = 2; t <= 20; t++) {
        runTick(role, creeps);
        assert(!(stray.pos.roomName === 'W0N2' && stray.pos.y === 13 && stray.pos.x >= 23 && stray.pos.x <= 27),
            't' + t + ' concave catch-up does not stand on the U wall');
        if (stray.pos.roomName === 'W0N2' && stray.pos.y >= 17 && out < 0) out = t;
        if (out > 0) break;
        if (stray.pos.roomName !== 'W0N2') {
            out = t;
            break;
        }
    }
    assert(out > 0, 'concave catch-up leaves the U south by t20, got '
        + stray.pos.roomName + ':' + stray.pos.x + ',' + stray.pos.y + ' dir=' + stray._dir);
}

// Whole north edge is wall. Compass hop walks at a solid rim. Catch-up
// must pick a side that still has a portal.
function testSolidNorthEdgeUsesOtherExit() {
    boot();
    Game.map.getRoomTerrain = function (name) {
        return {
            get: function (x, y) {
                if (name === 'W0N2' && y === 0) return 1;
                return 0;
            },
        };
    };
    const creeps = [
        make({name: 'lsqE0', x: 24, y: 20, room: 'W0N4', leader: true, dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
        make({name: 'lsqE1', x: 25, y: 25, room: 'W0N2', dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
    ];
    const role = {
        creep: creeps[0],
        squadForWave: function () { return creeps; },
        isSquadCommitted: function () { return true; },
    };
    const stray = creeps[1];
    runTick(role, creeps);
    assert(stray._dir !== 1, 'a solid north edge does not take the compass hop, dir=' + stray._dir);
    assert(stray._dir === 3 || stray._dir === 7 || stray._dir === 5,
        'catch-up uses a side that still has a portal, dir=' + stray._dir);
}

// Cached findRoute wins over compass when the route's first exit is open.
function testFindRouteHopBeatsCompass() {
    boot();
    Game.map.findRoute = function (from, to) {
        if (from === 'W0N2' && to === 'W0N4') return [{exit: 7, room: 'W1N2'}];
        return [];
    };
    const creeps = [
        make({name: 'lsqR0', x: 24, y: 20, room: 'W0N4', leader: true, dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
        make({name: 'lsqR1', x: 25, y: 25, room: 'W0N2', dest: 'W0N4', colony: 'W0N1',
            misc: {formColony: 'W0N1', waitFor: 2, sealed: true}}),
    ];
    const role = {
        creep: creeps[0],
        squadForWave: function () { return creeps; },
        isSquadCommitted: function () { return true; },
    };
    const stray = creeps[1];
    runTick(role, creeps);
    assert(stray._dir === 7, 'catch-up follows the cached findRoute hop west, dir=' + stray._dir);
}

testStragglerNeverLatched();
testWallTileStragglerCatchup();
testDuoWallTileStragglerCatchup();
testConcaveDetourCatchup();
testSolidNorthEdgeUsesOtherExit();
testFindRouteHopBeatsCompass();
testAlignedCrossAllMove();
testSwampThreeWait();
testOwnHaulersPassable();
if (failed) {
    console.error('squad-move-model-harness: ' + failed + ' failure(s)');
    process.exit(1);
}
console.log('squad-move-model-harness: PASS');
