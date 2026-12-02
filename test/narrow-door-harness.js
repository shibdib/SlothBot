/*
 * Dojo SB-24: the W0N2 north exit shape (exit x=25,26; 27,0 is wall; swamp
 * approach). The 2x2 lines its front columns up with the two open exit tiles,
 * one tile back, and a body that rolled into the next room is not latched
 * back over the exit it came in on.
 * Run: node test/narrow-door-harness.js
 */
'use strict';
const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));

let failed = 0;
function assert(cond, msg) { if (!cond) { failed++; console.error('FAIL ' + msg); } }

function w0n2North() {
    return engine.openCost(function (x, y) {
        if (y === 0) return (x === 25 || x === 26) ? 'plain' : 'wall';
        if (y >= 1 && y <= 6 && x >= 23 && x <= 28) return 'swamp';
        return 'plain';
    });
}

function testDoorColumns() {
    const cost = w0n2North();
    for (const prefer of [26.5, 27, 30, 20]) {
        const portal = engine.findPortal(cost, 1, prefer, null, null, null);
        assert(portal && portal.along === 25, 'prefer ' + prefer + ': lane is the 25,26 pair, got ' + JSON.stringify(portal));
        assert(portal && portal.width === 2, 'the door is two tiles wide');
    }
    // A saved lane that runs onto the wall at 27,0 is not kept.
    const saved = engine.findPortal(cost, 1, 27, null, 26, null);
    assert(saved && saved.along === 25, 'a saved 26,27 lane is dropped for 25,26, got ' + JSON.stringify(saved));
    const run = engine.doorRun(cost, 1, 25);
    assert(run.length === 2 && run[0].x === 25 && run[1].x === 26, 'door run is x=25..26');
    const slots = engine.stagingSlots(run, 1, 25).map((t) => t.x + ',' + t.y).sort();
    assert(JSON.stringify(slots) === JSON.stringify(['25,1', '25,2', '26,1', '26,2']), 'staging 2x2 sits one tile back on the door columns, got ' + slots);
    for (const s of slots) {
        const [x] = s.split(',').map(Number);
        assert(x !== 27, 'no staging slot in the walled column 27');
    }
}

function testNoLatchBack() {
    // Lead body rolled into W0N3 on its south edge; the rest are still in W0N2.
    const members = [
        {name: 'a', room: 'W0N3', x: 25, y: 49, fatigue: 0},
        {name: 'b', room: 'W0N2', x: 26, y: 1, fatigue: 0},
        {name: 'c', room: 'W0N2', x: 25, y: 2, fatigue: 400},
        {name: 'd', room: 'W0N2', x: 26, y: 2, fatigue: 0},
    ];
    const intents = {a: {dir: 1, source: 'pack'}, b: {dir: 1, source: 'pack'}, c: {dir: 0, source: 'hold'}, d: {dir: 0, source: 'hold'}};
    engine.guardCombatExit(intents, members, 'W0N4', 'W0N3', 5);
    assert(intents.a.dir === 1, 'a body on the safe room arrival edge keeps stepping inland, got ' + JSON.stringify(intents.a));
    // A lone body about to step onto the combat-facing exit is still latched.
    const lone = [
        {name: 'a', room: 'W0N3', x: 25, y: 1, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 26, y: 3, fatigue: 0},
        {name: 'c', room: 'W0N3', x: 25, y: 4, fatigue: 0},
        {name: 'd', room: 'W0N3', x: 26, y: 4, fatigue: 0},
    ];
    const li = {a: {dir: 1, source: 'pack'}, b: {dir: 0}, c: {dir: 0}, d: {dir: 0}};
    engine.guardCombatExit(li, lone, 'W0N4', 'W0N3', 5);
    assert(li.a.dir !== 1, 'a lone step onto the combat exit is still latched, got ' + JSON.stringify(li.a));
    // Catch-up: three mates already in W0N2, straggler at W0N1 25,1 stepping north.
    const stray = [
        {name: 'a', room: 'W0N1', x: 25, y: 1, fatigue: 0},
        {name: 'b', room: 'W0N2', x: 24, y: 46, fatigue: 0},
        {name: 'c', room: 'W0N2', x: 25, y: 46, fatigue: 0},
        {name: 'd', room: 'W0N2', x: 24, y: 47, fatigue: 0},
    ];
    const si = {a: {dir: 1, source: 'pack', action: 'cross'}, b: {dir: 0}, c: {dir: 0}, d: {dir: 0}};
    engine.squadStep(si, stray, {goalRoom: 'W0N3', dest: 'W0N3', safeRoom: 'W0N1'});
    assert(si.a.dir === 1 && si.a.reason !== 'latch',
        'a straggler stepping onto the exit toward its mates is not latched, got ' + JSON.stringify(si.a));
}


function quad(minX, minY, fat) {
    return [
        {name: 'a', room: 'W0N2', x: minX, y: minY, fatigue: fat || 0},
        {name: 'b', room: 'W0N2', x: minX + 1, y: minY, fatigue: fat || 0},
        {name: 'c', room: 'W0N2', x: minX, y: minY + 1, fatigue: fat || 0},
        {name: 'd', room: 'W0N2', x: minX + 1, y: minY + 1, fatigue: fat || 0},
    ];
}

function testSidewaysFirst() {
    const cost = w0n2North();
    const anchor = engine.packAnchor(1, 25);
    assert(anchor.x === 25 && anchor.y === 1, 'pack anchor for the 25,26 door is 25,1, got ' + JSON.stringify(anchor));
    // The r6 failure: square at 26-27,1-2 (and one row back) beside the wall.
    assert(engine.sideSlideDir({x: 26, y: 1}, 1, anchor, cost) === 7, 'front row on y=1 off-column slides straight left');
    assert(engine.sideSlideDir({x: 27, y: 2}, 1, anchor, cost) === 7, 'two rows back still slides left first');
    assert(engine.sideSlideDir({x: 23, y: 3}, 1, anchor, cost) === 3, 'off-column on the other side slides right');
    assert(engine.sideSlideDir({x: 25, y: 2}, 1, anchor, cost) === 0, 'already on the door columns: no slide');
    assert(engine.sideSlideDir({x: 28, y: 6}, 1, anchor, cost) === 0, 'far from the door: normal approach');
    // Through the scripted cross: every body takes the same sideways step.
    const cross = engine.scriptedCross(quad(26, 2), 1, 25, 'W0N2', 'W0N3', cost, null, null, false, 0);
    const dirs = ['a', 'b', 'c', 'd'].map((n) => cross && cross.intents && cross.intents[n] && cross.intents[n].dir);
    assert(dirs.every((d) => d === 7), 'scripted cross slides the whole 2x2 left, got ' + JSON.stringify(dirs));
    assert(dirs.every((d) => d !== 1 && d !== 8), 'no body steps toward the exit while off-column');
}

function testDoorIgnoresOwnScouts() {
    // Our scouts on 25,1 and 26,0 must not hide the only 2-wide lane.
    const scouts = [
        {id: 's1', my: true, pos: {x: 25, y: 1, roomName: 'W0N2'}, fatigue: 0, memory: {role: 'scout'}, hasActiveBodyparts: () => true, move: () => 0},
        {id: 's2', my: true, pos: {x: 26, y: 0, roomName: 'W0N2'}, fatigue: 0, memory: {role: 'scout'}, hasActiveBodyparts: () => true, move: () => 0},
    ];
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.Game = {time: 1, rooms: {W0N2: {find: (t) => (t === global.FIND_CREEPS ? scouts : [])}}};
    const hard = engine.costFor('W0N2', {});
    const soft = engine.costFor('W0N2', {}, {ownPass: true});
    assert(hard(25, 1) >= engine.BLOCKED, 'squad step cost still treats a scout as an obstacle');
    assert(soft(25, 1) < engine.BLOCKED && soft(26, 0) < engine.BLOCKED, 'door cost lets shove-able own creeps through');
    delete global.Game;
}

function testCrossShovesOwn() {
    const src = require('fs').readFileSync(path.join(__dirname, '../default/modules/squadEngine.js'), 'utf8');
    const i = src.indexOf("if (decided.phase === 'exit-cross') {");
    assert(i > 0 && src.indexOf('yieldTiles(members, byRoom[rn])', i) > i, 'the exit cross asks own creeps on the next tiles to step aside');
}

function testShoveOntoOpenTile() {
    // Seed 1 home: waller on 32,15 beside the broken square. Its far side is
    // wall and another creep; the only free tile is 31,16. The shove must use
    // it, not report OK for a step into a wall.
    const open = {'32,15': 1, '31,16': 1, '32,16': 1, '31,14': 1, '32,14': 1, '31,15': 1, '30,15': 1};
    let moved = 0;
    const wal = {id: 'w1', my: true, pos: {x: 32, y: 15, roomName: 'W9N9'}, fatigue: 0, memory: {role: 'waller'},
        hasActiveBodyparts: () => true, move: (d) => { moved = d; return 0; }};
    const other = {id: 'h1', my: true, pos: {x: 32, y: 16, roomName: 'W9N9'}, fatigue: 0, memory: {role: 'hauler'}};
    const squad = [[31, 14], [32, 14], [31, 15], [30, 15]].map((p, i) => ({id: 'q' + i, my: true, pos: {x: p[0], y: p[1], roomName: 'W9N9'}, memory: {grouped: true}}));
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.Game = {time: 1,
        map: {getRoomTerrain: () => ({get: (x, y) => (open[x + ',' + y] ? 0 : 1)})},
        rooms: {W9N9: {find: (t) => (t === global.FIND_CREEPS ? [wal, other].concat(squad) : [])}}};
    const ok = engine.shoveOff(wal, [{x: 32, y: 15, room: 'W9N9'}, {x: 31, y: 15, room: 'W9N9'}, {x: 32, y: 14, room: 'W9N9'}]);
    assert(ok && moved === 6, 'waller steps to the one open tile 31,16 (dir 6), got ok=' + ok + ' dir=' + moved);
    delete global.Game;
}

function testInlandLatchNoFatigueHold() {
    // Seed 4: latched north cross, square still at 18..19,10..11, all fatigue 0.
    // A plain step leaves this heavy body fatigue, but it is not the roll:
    // live fatigue holds the 2x2, predicted leftover does not.
    const swampy = engine.openCost(null);
    const mk = (n, x, y, fat) => ({
        name: n, x: x, y: y, room: 'W0N1', leader: n === 'a',
        fatigue: fat || 0, movePower: 4, weight: 20,
    });
    const inland = [mk('a', 18, 10), mk('b', 19, 10), mk('c', 18, 11), mk('d', 19, 11)];
    const inlandPlan = engine.plan({
        members: inland, time: 4, committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: swampy,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'cross',
            cross: {dir: 1, along: 25, from: 'W0N1', to: 'W0N2'},
        },
    });
    for (const m of inland) {
        assert(inlandPlan.intents[m.name] && inlandPlan.intents[m.name].dir,
            'inland body ' + m.name + ' keeps moving, got ' + JSON.stringify(inlandPlan.intents[m.name]));
    }
    const ring = [mk('a', 25, 1), mk('b', 26, 1), mk('c', 25, 2), mk('d', 26, 2)];
    const fresh = engine.plan({
        members: ring, time: 5, committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: swampy,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'cross',
            cross: {dir: 1, along: 25, from: 'W0N1', to: 'W0N2'},
        },
    });
    for (const m of ring) {
        assert(fresh.intents[m.name] && fresh.intents[m.name].dir === 1,
            'a fresh roll steps together, got ' + JSON.stringify(fresh.intents[m.name]));
    }
    ring[0].fatigue = 8;
    const tired = engine.plan({
        members: ring, time: 6, committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: swampy,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'cross',
            cross: {dir: 1, along: 25, from: 'W0N1', to: 'W0N2'},
        },
    });
    for (const m of ring) {
        assert(!tired.intents[m.name] || !tired.intents[m.name].dir,
            'live fatigue holds the whole 2x2, got ' + JSON.stringify(tired.intents[m.name]));
    }
}

function testRollIntoCombatRoom() {
    // Seeds 5-10: square staged at W0N3 25..26,1..2 rolls north into W0N4.
    const sq = [
        {name: 'a', room: 'W0N3', x: 25, y: 1, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 26, y: 1, fatigue: 0},
        {name: 'c', room: 'W0N3', x: 25, y: 2, fatigue: 0},
        {name: 'd', room: 'W0N3', x: 26, y: 2, fatigue: 0},
    ];
    const i1 = {a: {dir: 1, source: 'pack'}, b: {dir: 1, source: 'pack'}, c: {dir: 1, source: 'pack'}, d: {dir: 1, source: 'pack'}};
    engine.guardCombatExit(i1, sq, 'W0N4', 'W0N3', 5);
    for (const k of 'abcd') assert(i1[k].dir === 1, 'whole-square roll start: ' + k + ' keeps dir 1, got ' + JSON.stringify(i1[k]));
    // Next tick: front landed in W0N4, rear steps onto the exit.
    const half = [
        {name: 'a', room: 'W0N4', x: 25, y: 49, fatigue: 0},
        {name: 'b', room: 'W0N4', x: 26, y: 49, fatigue: 0},
        {name: 'c', room: 'W0N3', x: 25, y: 1, fatigue: 0},
        {name: 'd', room: 'W0N3', x: 26, y: 1, fatigue: 0},
    ];
    const i2 = {a: {dir: 1, source: 'pack'}, b: {dir: 1, source: 'pack'}, c: {dir: 1, source: 'pack'}, d: {dir: 1, source: 'pack'}};
    engine.guardCombatExit(i2, half, 'W0N4', 'W0N3', 5);
    assert(i2.c.dir === 1 && i2.d.dir === 1, 'rear finishes the roll, got ' + JSON.stringify([i2.c, i2.d]));
    // Retreat: the target square is already in the safe room. Bodies there
    // do not recross toward dest. That is squad state, not an edge latch.
    const i3 = {a: {dir: 5, source: 'pack'}, b: {dir: 5, source: 'pack'}, c: {dir: 1, source: 'pack'}, d: {dir: 1, source: 'pack'}};
    engine.squadStep(i3, half, {
        dest: 'W0N4', safeRoom: 'W0N3', goalRoom: 'W0N3', exitDir: 5, retreating: true,
        cross: {dir: 1, from: 'W0N3', to: 'W0N4'},
    });
    assert(i3.c.dir !== 1 && i3.d.dir !== 1, 'retreat: rear is latched, got ' + JSON.stringify([i3.c, i3.d]));
}

function testTravelThroughOwnHaulers() {
    // Seed 10: remote haulers and a waller parked in the 2-wide corridor north
    // of home (x=34..35, y=6..9). The square at 33,9 must keep its route.
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    const mk = (id, x, y, role) => ({id: id, my: true, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: 0, memory: {role: role},
        hasActiveBodyparts: () => true, move: () => 0});
    const own = [mk('h1', 34, 8, 'remoteHauler'), mk('h2', 35, 9, 'remoteHauler'), mk('h3', 34, 6, 'remoteHauler'), mk('w1', 36, 9, 'waller'), mk('s1', 35, 7, 'hauler')];
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.Game = {time: 1,
        map: {getRoomTerrain: () => ({get: (x, y) => (wallCh.indexOf((rows[y] || '')[x] || 'X') >= 0 ? 1 : 0)})},
        rooms: {W0N1: {find: (t) => (t === global.FIND_CREEPS ? own : [])}}};
    const goal = {x: 26, y: 0, range: 0};
    const hard = engine.costFor('W0N1', {});
    const soft = engine.costFor('W0N1', {}, {ownPass: true});
    assert(engine.squareTravelDir(33, 9, goal, soft, 0) === 2, 'square at the corridor mouth steps NE through shove-able haulers, got ' + engine.squareTravelDir(33, 9, goal, soft, 0));
    assert(engine.squareTravelDir(33, 9, goal, hard, 0) !== 2, 'hard cost still treats them as walls (the old hold)');
    // From the south the whole route reaches the exit without a hold or a detour into the 27,12 pocket.
    let ax = 34, ay = 20, prev = 0, seen = 0;
    for (let t = 0; t < 80; t++) {
        const d = engine.squareTravelDir(ax, ay, goal, soft, prev);
        if (!d) break;
        ax += [0, 0, 1, 1, 1, 0, -1, -1, -1][d]; ay += [0, -1, -1, 0, 1, 1, 1, 0, -1][d];
        prev = d;
        if (ax <= 28 && ay >= 12) seen++;
    }
    assert(ay <= 1 && seen === 0, 'route reaches the exit mouth, ended at ' + ax + ',' + ay + ' pocketVisits=' + seen);
    delete global.Game;
}

function testNoCulDeSacHeading() {
    // Seed 4: from the lab apron at 38,19 the closer step is NE into the swamp
    // pocket under 39-41,16. The route to the exit must never enter it.
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.Game = {time: 1,
        map: {getRoomTerrain: () => ({get: (x, y) => (wallCh.indexOf((rows[y] || '')[x] || 'X') >= 0 ? 1 : 0)})},
        rooms: {W0N1: {find: () => []}}};
    const goal = {x: 26, y: 0, range: 0};
    const soft = engine.costFor('W0N1', {}, {ownPass: true});
    const starts = [[38, 19], [37, 20], [35, 28]];
    for (let s = 0; s < starts.length; s++) {
        let ax = starts[s][0], ay = starts[s][1], prev = 0, pocket = 0, steps = 0;
        for (; steps < 80; steps++) {
            const d = engine.squareTravelDir(ax, ay, goal, soft, prev);
            if (!d) break;
            ax += [0, 0, 1, 1, 1, 0, -1, -1, -1][d]; ay += [0, -1, -1, 0, 1, 1, 1, 0, -1][d];
            prev = d;
            if (ax >= 39 && ay <= 17) pocket++;
        }
        assert(ay <= 1 && pocket === 0 && steps < 60, 'start ' + starts[s] + ' reaches the exit without the pocket: ended ' + ax + ',' + ay + ' pocket=' + pocket + ' steps=' + steps);
    }
    delete global.Game;
}

function testAlignIgnoresShoveableScouts() {
    // Seed 2: scouts on the lanes beside the north door were hard walls to the align
    // search, so the square at the corridor top walked a 60-tile detour round home.
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    const mk = (id, x, y) => ({id: id, name: id, my: true, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: 0, memory: {role: 'scout'},
        hasActiveBodyparts: () => true, move: () => 0});
    const own = [];
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.Game = {time: 1,
        map: {getRoomTerrain: () => ({get: (x, y) => (wallCh.indexOf((rows[y] || '')[x] || 'X') >= 0 ? 1 : 0)})},
        rooms: {W0N1: {find: (t) => (t === global.FIND_CREEPS ? own : [])}}};
    [[29, 1], [29, 2], [29, 3]].forEach((b, i) => own.push(mk('b' + i, b[0], b[1])));
    const hard = engine.costFor('W0N1', {});
    const soft = engine.costFor('W0N1', {}, {ownPass: true});
    const q = [[0, 0], [1, 0], [0, 1], [1, 1]].map((o, i) => ({name: 'm' + i, x: 33 + o[0], y: 4 + o[1], room: 'W0N1', fatigue: 0}));
    const cross = engine.scriptedCross(q, 1, 25, 'W0N1', 'W0N2', hard, null, null, false, 0, soft);
    assert(cross.sub === 'align' && cross.intents.m0.dir === 8, 'align heads west to the door past shove-able scouts, got dir ' + cross.intents.m0.dir);
    delete global.Game;
}

function testAlignThroughApproachHaulers() {
    // r19 seed 1: remote haulers on the W0N1 north approach. Align used hard
    // cost so the pack-move was not realized; doorCost walks through them.
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    const swampCh = '.';
    const mk = (id, x, y) => ({id: id, name: id, my: true, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: 0, memory: {role: 'remoteHauler'},
        hasActiveBodyparts: () => true, move: () => 0});
    const own = [mk('rHu8179', 28, 2), mk('rHu8606', 29, 2), mk('rHu8183', 30, 3)];
    global.FIND_CREEPS = global.FIND_CREEPS || 101;
    global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    global.Game = {time: 891,
        map: {getRoomTerrain: () => ({get: (x, y) => {
            const ch = (rows[y] || '')[x] || 'X';
            if (wallCh.indexOf(ch) >= 0) return 1;
            if (swampCh.indexOf(ch) >= 0) return 2;
            return 0;
        }})},
        rooms: {W0N1: {find: (t) => (t === global.FIND_CREEPS ? own : [])}}};
    engine.resetHeap();
    const hard = engine.costFor('W0N1', {});
    const soft = engine.costFor('W0N1', {}, {ownPass: true});
    const q = [[0, 0], [1, 0], [0, 1], [1, 1]].map((o, i) => ({name: 'm' + i, x: 32 + o[0], y: 3 + o[1], room: 'W0N1', fatigue: 0}));
    const cross = engine.scriptedCross(q, 1, 25, 'W0N1', 'W0N2', hard, null, null, false, 0, soft);
    const dir = cross && cross.intents && cross.intents.m0 && cross.intents.m0.dir;
    assert(cross.sub === 'align' && dir && dir !== 5 && dir !== 6,
        'align steps toward the door through shove-able haulers, not inland, got dir ' + dir);
    engine.resetHeap();
    delete global.Game;
}

function testNoSidestepWobble() {
    // Seeds 1/4/6/8: the shared step north is not takeable this tick (a creep on the landing). A
    // sidestep that gets no closer to the goal is a wobble, so the square holds.
    const cost = (x, y) => (y < 10 ? 255 : 1);
    const quad = [[10, 10], [11, 10], [10, 11], [11, 11]].map((o, i) => ({name: 'm' + i, x: o[0], y: o[1], room: 'W0N1', fatigue: 0}));
    const intents = {};
    quad.forEach((m) => { intents[m.name] = {dir: 1, source: 'pack', action: 'square'}; });
    engine.lockFormedSquare(intents, quad, cost, false, {x: 10, y: 0, range: 0});
    quad.forEach((m) => {
        assert(!intents[m.name].dir, 'a zero-progress sidestep is a hold, got dir ' + intents[m.name].dir);
    });
}

function testHoldBreakerBackStep() {
    const cost = (x, y) => ((y < 10 || x < 10 || x > 11) ? 255 : 1);
    const base = [[10, 10], [11, 10], [10, 11], [11, 11]];
    const goal = {x: 10, y: 0, range: 0};
    const names = ['m0', 'm1', 'm2', 'm3'];
    const runTick = (t) => {
        global.FIND_CREEPS = global.FIND_CREEPS || 101;
        global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
        global.Game = {time: t, rooms: {W0N1: {find: () => []}}};
        const quad = base.map((o, i) => ({name: 'm' + i, x: o[0], y: o[1], room: 'W0N1', fatigue: 0}));
        const intents = {};
        quad.forEach((m) => { intents[m.name] = {dir: 1, source: 'pack', action: 'square'}; });
        engine.lockFormedSquare(intents, quad, cost, false, goal);
        return intents;
    };
    engine.resetHeap();
    // Holds for ticks 200..215 (16 consecutive calls). The back-step needs run.n > 16,
    // so the 17th consecutive call (tick 216) is the first south step. The breaker
    // retries each following tick for HOLD_BREAK_STEPS (6): ticks 216..221 step.
    for (let t = 200; t <= 215; t++) {
        const got = runTick(t);
        names.forEach((k) => assert(got[k].dir === 0, 'back-step hold tick ' + t + ': ' + k + ' is a hold, got ' + got[k].dir));
    }
    for (let t = 216; t <= 221; t++) {
        const hit = runTick(t);
        names.forEach((k) => {
            assert(hit[k].dir === 5, 'long hold steps back south tick ' + t + ': ' + k + ' dir 5, got ' + hit[k].dir);
            assert(hit[k].source === 'pack', 'back-step is issued as pack: ' + k + ' got ' + hit[k].source);
        });
    }
    const spent = runTick(222);
    names.forEach((k) => assert(spent[k].dir === 0, 'after six back-steps the square holds again: ' + k + ' got ' + spent[k].dir));
    engine.resetHeap();
    delete global.Game;
}

function testHoldBreakerSidestep() {
    const cost = (x, y) => (y < 10 ? 255 : 1);
    const base = [[10, 10], [11, 10], [10, 11], [11, 11]];
    const goal = {x: 10, y: 0, range: 0};
    const names = ['m0', 'm1', 'm2', 'm3'];
    const runTick = (t) => {
        global.FIND_CREEPS = global.FIND_CREEPS || 101;
        global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
        global.Game = {time: t, rooms: {W0N1: {find: () => []}}};
        const quad = base.map((o, i) => ({name: 'm' + i, x: o[0], y: o[1], room: 'W0N1', fatigue: 0}));
        const intents = {};
        quad.forEach((m) => { intents[m.name] = {dir: 1, source: 'pack', action: 'square'}; });
        engine.lockFormedSquare(intents, quad, cost, false, goal);
        return intents;
    };
    engine.resetHeap();
    for (let t = 100; t <= 107; t++) {
        const got = runTick(t);
        names.forEach((k) => assert(got[k].dir === 0, 'held tick ' + t + ': ' + k + ' is a hold, got ' + got[k].dir));
    }
    const hit = runTick(108);
    const d = hit.m0.dir;
    assert(d === 3 || d === 7, 'the 9th held tick takes a lateral sidestep, got ' + d);
    names.forEach((k) => assert(hit[k].dir === d && hit[k].source === 'pack', 'sidestep is shared by all four, ' + k + ' got ' + JSON.stringify(hit[k])));
    for (let t = 109; t <= 113; t++) {
        const more = runTick(t);
        names.forEach((k) => assert(more[k].dir === d && more[k].source === 'pack', 'sidestep repeats while the run lasts, tick ' + t + ': ' + k + ' got ' + JSON.stringify(more[k])));
    }
    const spent = runTick(114);
    names.forEach((k) => assert(spent[k].dir === 0, 'after six sidesteps the square holds: ' + k + ' got ' + spent[k].dir));
    const gap = runTick(120);
    names.forEach((k) => assert(gap[k].dir === 0, 'after a gap the counter restarts and it holds again: ' + k));
    engine.resetHeap();
    delete global.Game;
}

function testTiredCreepBesideLanding() {
    // SB-63 qbf s3: a tired own drone (fatigue > 0, cannot step this tick) beside the lane is no threat.
    // Only one standing ON a landing tile blocks the step. Open ground, goal north.
    const cost = (x, y) => (y < 4 ? 255 : 1);
    const base = [[10, 10], [11, 10], [10, 11], [11, 11]];
    const goal = {x: 10, y: 0, range: 0};
    const mk = (id, x, y, fat) => ({id: id, name: id, my: true, spawning: false, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: fat, memory: {role: 'drone'},
        hasActiveBodyparts: () => true, move: () => 0});
    const run = (creeps, t) => {
        global.FIND_CREEPS = global.FIND_CREEPS || 101;
        global.FIND_CONSTRUCTION_SITES = global.FIND_CONSTRUCTION_SITES || 111;
        global.Game = {time: t, rooms: {W0N1: {find: (k) => (k === global.FIND_CREEPS ? creeps : [])}}};
        const quad = base.map((o, i) => ({name: 'm' + i, x: o[0], y: o[1], room: 'W0N1', fatigue: 0}));
        const intents = {};
        quad.forEach((m) => { intents[m.name] = {dir: 1, source: 'pack', action: 'square'}; });
        engine.lockFormedSquare(intents, quad, cost, false, goal);
        return intents;
    };
    engine.resetHeap();
    // landing north is (10,9),(11,9). Tired drone at (12,9) is beside it, not on it: the step goes.
    let got = run([mk('droPre', 12, 9, 20)], 300);
    ['m0', 'm1', 'm2', 'm3'].forEach((k) => assert(got[k].dir === 1, 'tired creep beside the landing does not hold the square, ' + k + ' got ' + got[k].dir));
    // A tired drone ON the landing still blocks (it cannot be shoved).
    engine.resetHeap();
    got = run([mk('droPre', 11, 9, 20)], 310);
    ['m0', 'm1', 'm2', 'm3'].forEach((k) => assert(got[k].dir !== 1, 'tired creep on the landing still blocks the step, ' + k + ' got ' + got[k].dir));
    engine.resetHeap();
    delete global.Game;
}

testNoSidestepWobble();
testTiredCreepBesideLanding();
testHoldBreakerSidestep();
testHoldBreakerBackStep();
testAlignIgnoresShoveableScouts();
testNoCulDeSacHeading();
testTravelThroughOwnHaulers();
testAlignThroughApproachHaulers();
testRollIntoCombatRoom();
testInlandLatchNoFatigueHold();
testShoveOntoOpenTile();
testCrossShovesOwn();
testDoorColumns();
testNoLatchBack();
testSidewaysFirst();
testDoorIgnoresOwnScouts();
if (failed) { console.error('narrow-door-harness: ' + failed + ' failure(s)'); process.exit(1); }
console.log('narrow-door-harness: PASS');
