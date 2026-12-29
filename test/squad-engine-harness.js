/*
 * Formation path, choke downgrade, exit crossing, one intent, retreat latch.
 * Run: node test/squad-engine-harness.js
 */

'use strict';

const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function wallGrid(blocks) {
    const set = Object.create(null);
    const list = blocks || [];
    for (let i = 0; i < list.length; i++) set[list[i].x + ',' + list[i].y] = list[i].kind || 'wall';
    return engine.openCost(function (x, y) {
        return set[x + ',' + y] || 'plain';
    });
}

function testFootprint() {
    const mask = engine.MASKS[0];
    const cost = wallGrid([{x: 11, y: 10, kind: 'wall'}]);
    assert(engine.footprintCost(10, 10, mask, cost) === engine.BLOCKED, 'a wall under the mask blocks the anchor');
    assert(engine.footprintCost(12, 12, mask, cost) === engine.PLAIN, 'open ground is cost 1');
    const swamp = wallGrid([{x: 5, y: 5, kind: 'swamp'}]);
    assert(engine.footprintCost(5, 5, mask, swamp) === engine.SWAMP, 'one swamp tile costs the whole footprint 5');
    assert(engine.footprintCost(49, 49, mask, engine.openCost(null)) === engine.BLOCKED, 'a mask that leaves the map is blocked');
    assert(engine.stepCost(0, 0, 8, engine.FILE_MASK, engine.openCost(null)) === 0, 'a corner step off the map is not a step');
}

function testPlainsGap() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x === 8 || x === 9) continue;
        if (x === 40) blocks.push({x: x, y: 20, kind: 'swamp'});
        else blocks.push({x: x, y: 20, kind: 'wall'});
    }
    blocks.push({x: 39, y: 20, kind: 'wall'});
    blocks.push({x: 41, y: 20, kind: 'wall'});
    const cost = wallGrid(blocks);
    const pack = engine.searchPath({x: 25, y: 30}, {x: 25, y: 10}, cost, engine.MASKS[0], 0, 4000);
    assert(pack.incomplete === false, 'the 2x2 path crosses the plains gap, incomplete=' + pack.incomplete);
    let west = false;
    let east = false;
    const path = pack.path || [];
    for (let i = 0; i < path.length; i++) {
        if (path[i].y <= 21 && path[i].x <= 10) west = true;
        if (path[i].x === 40 && path[i].y <= 21) east = true;
    }
    assert(west && !east, 'the packed path uses the west plains gap, not the east swamp');
    const onlyChoke = [];
    for (let x = 0; x < 50; x++) {
        if (x === 40) onlyChoke.push({x: x, y: 20, kind: 'swamp'});
        else onlyChoke.push({x: x, y: 20, kind: 'wall'});
    }
    const chokeCost = wallGrid(onlyChoke);
    const file = engine.searchPath({x: 40, y: 30}, {x: 40, y: 10}, chokeCost, engine.FILE_MASK, 0, 4000);
    assert(file.incomplete === false, 'a single file fits the east swamp choke');
    const packedChoke = engine.searchPath({x: 40, y: 30}, {x: 40, y: 10}, chokeCost, engine.MASKS[0], 0, 4000);
    assert(packedChoke.incomplete === true, 'the 2x2 mask does not fit the one-tile choke');
}

function testChokeDowngrade() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x !== 25) blocks.push({x: x, y: 15, kind: 'wall'});
        if (x !== 25) blocks.push({x: x, y: 16, kind: 'wall'});
    }
    const cost = wallGrid(blocks);
    const open = [
        {name: 'L', x: 25, y: 18, room: 'W0N3', leader: true},
        {name: 'a', x: 26, y: 18, room: 'W0N3'},
        {name: 'b', x: 25, y: 19, room: 'W0N3'},
        {name: 'c', x: 26, y: 19, room: 'W0N3'},
    ];
    const first = engine.plan({
        members: open,
        time: 10,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: cost,
        facing: 0,
    });
    const stepDirs = [first.intents.L, first.intents.a, first.intents.b, first.intents.c].map(function (i) { return i && i.dir; });
    assert(first.shape === 'pack' && stepDirs[0] === 1 && stepDirs.every(function (d) { return d === 1; }),
        'a square steps north toward a gap while that footprint fits, got ' + stepDirs.join(','));
    const against = [
        {name: 'L', x: 25, y: 16, room: 'W0N3', leader: true},
        {name: 'a', x: 26, y: 16, room: 'W0N3'},
        {name: 'b', x: 25, y: 17, room: 'W0N3'},
        {name: 'c', x: 26, y: 17, room: 'W0N3'},
    ];
    const filed = engine.plan({
        members: against,
        time: 11,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: cost,
        facing: 0,
    });
    assert(filed.shape === 'file' && filed.choke, 'the tick the 1-wide row blocks the footprint, it files, shape=' + filed.shape);
    assert(filed.intents.L && filed.intents.L.dir, 'the leader keeps a file step through the gap, got ' + JSON.stringify(filed.intents.L));
}

// Front pair on the first inland row, rear pair on the exit ring.
// The hold used to stick and the rear rolled onto the front.
function testExitRollChain() {
    const north = [
        {name: 'F0', x: 24, y: 47, room: 'W0N2', leader: true},
        {name: 'F1', x: 25, y: 47, room: 'W0N2'},
        {name: 'B0', x: 24, y: 48, room: 'W0N2'},
        {name: 'B1', x: 25, y: 48, room: 'W0N2'},
    ];
    const northPlan = engine.plan({
        members: north, time: 4,
        sq: {phase: 'exit-cross', since: 1, shape: 'pack', why: 'crossing', cross: {dir: 1, along: 24, from: 'W0N1', to: 'W0N2'}},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: engine.openCost(null), facing: 0,
    });
    assert(northPlan.intents.F0.dir === 1 && northPlan.intents.F0.reason === 'roll-in',
        'the north front pair steps inland instead of holding, ' + JSON.stringify(northPlan.intents.F0));
    assert(northPlan.intents.B0.dir === 1 && northPlan.intents.B0.reason === 'roll-in',
        'the rear pair keeps the exit roll, ' + JSON.stringify(northPlan.intents.B0));
    const south = [
        {name: 'F0', x: 24, y: 2, room: 'W0N1', leader: true},
        {name: 'F1', x: 25, y: 2, room: 'W0N1'},
        {name: 'B0', x: 24, y: 1, room: 'W0N1'},
        {name: 'B1', x: 25, y: 1, room: 'W0N1'},
    ];
    const southPlan = engine.plan({
        members: south, time: 4,
        sq: {phase: 'exit-cross', since: 1, shape: 'pack', why: 'crossing', cross: {dir: 5, along: 24, from: 'W0N2', to: 'W0N1'}},
        committed: true, dest: 'W0N1', goalRoom: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
    });
    assert(southPlan.intents.F0.dir === 5 && southPlan.intents.F0.reason === 'roll-in',
        'the south front pair steps inland instead of holding, ' + JSON.stringify(southPlan.intents.F0));
    assert(southPlan.intents.B0.reason === 'roll-in' && southPlan.intents.B0.dir === 5,
        'the south rear pair rolls in behind them, ' + JSON.stringify(southPlan.intents.B0));
}

// A formed committed quad paths from where it stands. The forming anchor is gone.
function testFormedDropsAnchor() {
    const members = [
        {name: 'A', x: 18, y: 35, room: 'W0N1', leader: true},
        {name: 'B', x: 19, y: 35, room: 'W0N1'},
        {name: 'C', x: 18, y: 36, room: 'W0N1'},
        {name: 'D', x: 19, y: 36, room: 'W0N1'},
    ];
    const saved = {ax: 19, ay: 34, assign: {A: {x: 19, y: 34}, B: {x: 20, y: 34}, C: {x: 19, y: 35}, D: {x: 20, y: 35}}};
    const planned = engine.plan({
        members: members, time: 8,
        sq: {phase: 'reform', since: 1, shape: 'pack', why: 'pack', reform: saved, stall: 4},
        committed: true, dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
    });
    assert(planned.intents.A.dir === 1 && planned.intents.A.source === 'pack',
        'a formed quad steps toward the exit, not back to the forming anchor, ' + JSON.stringify(planned.intents.A));
    assert(!planned.sq.reform, 'the forming anchor is dropped once the quad exists, ' + JSON.stringify(planned.sq.reform));
    const tired = engine.plan({
        members: [
            {name: 'A', x: 18, y: 36, room: 'W0N1', leader: true, fatigue: 0},
            {name: 'B', x: 19, y: 36, room: 'W0N1', fatigue: 0},
            {name: 'C', x: 20, y: 36, room: 'W0N1', fatigue: 0},
            {name: 'D', x: 24, y: 21, room: 'W0N1', fatigue: 280},
        ],
        time: 12,
        sq: {phase: 'reform', since: 1, shape: 'pack', why: 'pack', stall: 8},
        committed: true, dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
    });
    assert(!tired.sq.stall, 'waiting on a tired squadmate does not count as a stall, ' + tired.sq.stall);
}

function testExitArrivalInland() {
    const members = [
        {name: 'A0', x: 24, y: 47, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 47, room: 'W0N2'},
        {name: 'A2', x: 24, y: 48, room: 'W0N2'},
        {name: 'A3', x: 25, y: 49, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members, time: 8,
        sq: {phase: 'exit-cross', since: 1, shape: 'pack', why: 'crossing', cross: {dir: 1, along: 24, from: 'W0N1', to: 'W0N2'}},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2', colony: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
    });
    engine.guardCombatExit(planned.intents, members, 'W0N2', 'W0N1', 5);
    const arrived = planned.intents.A3;
    assert(arrived && arrived.dir === 1 && arrived.dir !== 0,
        'the body on the exit tile steps inland, ' + JSON.stringify(arrived));
    members[3].y = 48;
    const next = engine.plan({
        members: members, time: 9,
        sq: planned.sq, committed: true, dest: 'W0N2', goalRoom: 'W0N2', colony: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
    });
    assert(engine.isSquare(members), 'stepping inland closes the 2x2, ' + JSON.stringify(members));
    assert(!next.intents.A3 || next.intents.A3.reason !== 'together',
        'the exit body is not held on the tile, ' + JSON.stringify(next.intents.A3));
}

function testReformSkipsDoorWall() {
    const members = [
        {name: 'A', x: 24, y: 46, room: 'W0N2', leader: true},
        {name: 'B', x: 25, y: 46, room: 'W0N2'},
        {name: 'C', x: 24, y: 47, room: 'W0N2'},
        {name: 'D', x: 20, y: 40, room: 'W0N2'},
    ];
    const cost = engine.openCost(function (x, y) {
        if (x === 20 && (y === 48 || y === 49)) return 'wall';
        return 'plain';
    });
    const planned = engine.plan({
        members: members, time: 7,
        sq: {phase: 'reform', since: 1, shape: 'pack', why: 'pack'},
        committed: true, dest: 'W0N3', goalRoom: 'W0N3', colony: 'W0N1',
        costAt: cost, facing: 0,
    });
    const assign = planned.sq && planned.sq.reform && planned.sq.reform.assign;
    const names = assign ? Object.keys(assign) : [];
    for (let i = 0; i < names.length; i++) {
        const slot = assign[names[i]];
        assert(slot && slot.y !== 0 && slot.y !== 49 && slot.x !== 0 && slot.x !== 49,
            names[i] + ' reform slot is an exit coordinate, ' + JSON.stringify(slot));
        assert(!(slot.x === 20 && (slot.y === 48 || slot.y === 49)),
            names[i] + ' reform slot is the door wall, ' + JSON.stringify(slot));
    }
    const step = planned.intents.D;
    assert(!step || step.dir !== 5 || members[3].y + 1 < 48,
        'the straggler is not sent onto the door wall, ' + JSON.stringify(step));
}

function testArrivalHold() {
    const members = [
        {name: 'A0', x: 24, y: 45, room: 'W0N3', leader: true},
        {name: 'A1', x: 25, y: 45, room: 'W0N3'},
        {name: 'A2', x: 24, y: 46, room: 'W0N3'},
        {name: 'A3', x: 25, y: 46, room: 'W0N3'},
    ];
    const planned = engine.plan({
        members: members, time: 51,
        sq: {phase: 'exit-cross', since: 47, shape: 'pack', why: 'crossing'},
        committed: true, dest: 'W0N3', goalRoom: 'W0N3', colony: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
    });
    assert(planned.sq.goalRoom === 'W0N3',
        'arrival keeps the target room, ' + planned.phase + ' ' + planned.sq.goalRoom);
    assert(engine.chooseIntent({
        inDest: true, doorRetreat: true, age: 8, prev: 'engage',
        hurt: false, recentDamage: false, sustained: false, damageOverHeal: false, critical: false,
    }) === '', 'arrival without damage does not retreat home');
    assert(engine.chooseIntent({
        inDest: true, doorRetreat: true, forecast: true, age: 8, prev: 'engage',
        hurt: false, recentDamage: false, sustained: false, damageOverHeal: false, critical: false,
    }) !== 'retreat', 'a forecast with no hits does not leave through the door');
    assert(engine.chooseIntent({
        inDest: true, doorRetreat: true, age: 8, prev: 'engage',
        hurt: true, recentDamage: true,
    }) === 'retreat', 'arrival with damage still retreats');
    assert(engine.chooseIntent({
        inDest: true, doorRetreat: true, intent: 'pullback', prev: 'pullback', age: 4,
        recentDamage: true, hurt: true,
    }) === 'retreat', 'a door-band pullback that is still taking hits retreats');
    assert(engine.chooseIntent({
        inDest: true, doorRetreat: true, intent: 'pullback', prev: 'pullback', age: 4,
        forecast: true, hurt: false, recentDamage: false, sustained: false, critical: false,
    }) === 'pullback', 'a door-band pullback with only a forecast stays in the room');
}

function testPocketDoesNotReverse() {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const blocks = [];
    for (let x = 14; x <= 17; x++) blocks.push({x: x, y: 37, kind: 'wall'});
    blocks.push({x: 14, y: 38, kind: 'wall'});
    blocks.push({x: 17, y: 38, kind: 'wall'});
    const cost = wallGrid(blocks);
    const base = [
        {name: 'A', x: 15, y: 38, room: 'W0N1', leader: true},
        {name: 'B', x: 16, y: 38, room: 'W0N1'},
        {name: 'C', x: 15, y: 39, room: 'W0N1'},
        {name: 'D', x: 16, y: 39, room: 'W0N1'},
    ];
    function step(members, sq, time) {
        return engine.plan({
            members: members, time: time, sq: sq || {phase: 'travel', since: 1},
            committed: true, dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
            goal: {x: 25, y: 1, range: 0}, costAt: cost,
        });
    }
    const first = step(base, {phase: 'travel', since: 1}, 1);
    const dir1 = first.intents.A && first.intents.A.dir;
    assert(dir1, 'a north-walled square still takes a step, dir ' + dir1);
    const moved = base.map(function (m) {
        return {name: m.name, x: m.x + DX[dir1], y: m.y + DY[dir1], room: m.room, leader: m.leader};
    });
    const second = step(moved, first.sq, 2);
    const dir2 = second.intents.A && second.intents.A.dir;
    assert(dir2 !== ((dir1 + 3) % 8) + 1,
        'two plans in a north-walled pocket do not reverse, ' + dir1 + ' then ' + dir2);
    const flipped = [
        {name: 'D', x: 16, y: 39, room: 'W0N1', leader: true},
        {name: 'C', x: 15, y: 39, room: 'W0N1'},
        {name: 'B', x: 16, y: 38, room: 'W0N1'},
        {name: 'A', x: 15, y: 38, room: 'W0N1'},
    ];
    const other = step(flipped, {phase: 'travel', since: 1}, 1);
    const dirF = other.intents.A && other.intents.A.dir;
    assert(dirF === dir1, 'member order does not change the pocket step, ' + dir1 + ' vs ' + dirF);

    let members = base.map(function (m) {
        return {name: m.name, x: m.x, y: m.y, room: m.room, leader: m.leader};
    });
    let sq = {phase: 'travel', since: 1};
    let prev = 0;
    let minY = 38;
    let reversed = false;
    for (let t = 0; t < 80; t++) {
        const planned = step(members, sq, t + 1);
        const dir = planned.intents.A && planned.intents.A.dir || 0;
        if (prev && dir === ((prev + 3) % 8) + 1) reversed = true;
        if (dir) {
            for (let i = 0; i < members.length; i++) {
                members[i].x += DX[dir];
                members[i].y += DY[dir];
                if (members[i].y < minY) minY = members[i].y;
            }
        }
        prev = dir || prev;
        sq = planned.sq || sq;
    }
    assert(!reversed && minY <= 2,
        'the pocket square reaches the north exit toward W0N4, y ' + minY + ' reversed ' + reversed);

    const forming = [
        {name: 'A', x: 20, y: 20, room: 'W0N1', leader: true},
        {name: 'B', x: 21, y: 20, room: 'W0N1'},
        {name: 'C', x: 20, y: 21, room: 'W0N1'},
        {name: 'D', x: 21, y: 21, room: 'W0N1'},
    ];
    let formSq = {phase: 'assemble', since: 1};
    let far = 0;
    for (let t = 0; t < 8; t++) {
        const planned = engine.plan({
            members: forming, time: t + 1, sq: formSq,
            committed: false, dest: 'W0N4', goalRoom: 'W0N4',
            goal: {x: 10, y: 40, range: 0},
            costAt: engine.openCost(null),
        });
        const dir = planned.intents.A && planned.intents.A.dir || 0;
        if (dir) {
            for (let i = 0; i < forming.length; i++) {
                forming[i].x += DX[dir];
                forming[i].y += DY[dir];
            }
        }
        formSq = planned.sq || formSq;
        const drift = Math.max(Math.abs(forming[0].x - 20), Math.abs(forming[0].y - 20));
        if (drift > far) far = drift;
    }
    assert(far <= 2, 'forming does not drag the square more than 2 tiles, drift ' + far);
}

function testLongRouteFirstStep() {
    function corridor(x, y) {
        if (x < 2 || x > 47 || y < 2 || y > 20) return false;
        if (y % 2 === 0) return true;
        const above = y - 1;
        if (above % 4 === 2 && x === 47) return true;
        if (above % 4 === 0 && x === 2) return true;
        return false;
    }
    const cost = engine.openCost(function (x, y) { return corridor(x, y) ? 'plain' : 'wall'; });
    const found = engine.searchPath({x: 2, y: 2}, {x: 2, y: 6}, cost, engine.FILE_MASK, 0, 4000);
    const path = found.path || [];
    const second = path[1];
    const last = path[path.length - 1];
    assert(path.length > 64, 'the snake is longer than the old 64-tile rebuild, len ' + path.length);
    assert(second && Math.max(Math.abs(second.x - 2), Math.abs(second.y - 2)) === 1,
        'path[1] is the tile next to the start, ' + (second && (second.x + ',' + second.y)));
    assert(!found.incomplete && last && last.x === 2 && last.y === 6,
        'the long route reaches the goal, incomplete ' + found.incomplete + ' end ' + (last && (last.x + ',' + last.y)));
    assert(found.dir === 3, 'the first step is east along the corridor, dir ' + found.dir);
}

function testFormSpotStays() {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const members = [
        {name: 'A', x: 22, y: 28, room: 'W0N1', leader: true},
        {name: 'B', x: 26, y: 28, room: 'W0N1'},
        {name: 'C', x: 22, y: 32, room: 'W0N1'},
        {name: 'D', x: 27, y: 33, room: 'W0N1'},
    ];
    let sq = {phase: 'assemble', since: 1};
    let origin = null;
    let worst = 0;
    for (let t = 0; t < 12; t++) {
        const planned = engine.plan({
            members: members, time: t + 1, sq: sq,
            committed: false, dest: 'W0N1', goalRoom: 'W0N1', colony: 'W0N1',
            goal: {x: members[0].x, y: members[0].y, range: 0},
            costAt: engine.openCost(null),
        });
        const spot = planned.sq && planned.sq.reform;
        if (spot && !origin) origin = {x: spot.x, y: spot.y};
        if (spot && origin) {
            const drift = Math.max(Math.abs(spot.x - origin.x), Math.abs(spot.y - origin.y));
            if (drift > worst) worst = drift;
        }
        for (let i = 0; i < members.length; i++) {
            const step = planned.intents[members[i].name];
            const dir = step && step.dir || 0;
            if (!dir) continue;
            members[i].x += DX[dir];
            members[i].y += DY[dir];
        }
        const lx = members[0].x - 1;
        const ly = members[0].y + 1;
        let open = lx > 1 && ly < 48;
        for (let i = 1; i < members.length; i++) {
            if (members[i].x === lx && members[i].y === ly) open = false;
        }
        if (open) {
            members[0].x = lx;
            members[0].y = ly;
        }
        sq = planned.sq || sq;
    }
    assert(origin && worst <= 2,
        'form-up does not move the formation spot more than 2 tiles, drift ' + worst
        + ' from ' + (origin && (origin.x + ',' + origin.y)));
}

function testExitCross() {
    const members = [
        {name: 'A0', x: 24, y: 1, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 0, room: 'W0N1'},
        {name: 'A2', x: 24, y: 48, room: 'W0N2'},
        {name: 'A3', x: 25, y: 48, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members,
        time: 6,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'retreat-exit',
            cross: {dir: 5, along: 24, from: 'W0N2', to: 'W0N1'},
        },
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(planned.phase === 'exit-cross', 'regroup waits until the squad is in one room, got ' + planned.phase);
    assert(planned.intents.A0.dir === 0 && planned.intents.A0.reason === 'room',
        'a body already off the edge waits until the arrival needs that tile, got ' + JSON.stringify(planned.intents.A0));
    assert(planned.intents.A1.dir === 5 && planned.intents.A1.reason === 'roll-in',
        'the arrival edge steps inland, got ' + JSON.stringify(planned.intents.A1));
    assert(planned.intents.A2.dir === 5 && planned.intents.A3.dir === 5,
        'the pair still behind steps onto the exit behind the parked front, got ' + JSON.stringify(planned.intents));
}

// A0-A2 are with the leader in W0N2. A3 is a room behind, at 25,4.
// A3 walks north every tick. The others wait until A3 is in their room.
function testStragglerJoins() {
    const members = [
        {name: 'A0', x: 25, y: 25, room: 'W0N2', leader: true},
        {name: 'A1', x: 26, y: 25, room: 'W0N2'},
        {name: 'A2', x: 25, y: 26, room: 'W0N2'},
        {name: 'A3', x: 25, y: 4, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'file', why: 'route'};
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let joined = -1;
    for (let t = 1; t <= 12; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N3',
            goalRoom: 'W0N3',
            costAt: engine.openCost(null),
            facing: 0,
        });
        sq = planned.sq;
        const a3 = members.filter(function (m) { return m.name === 'A3'; })[0];
        const behind = a3.room !== 'W0N2';
        if (behind) {
            const step = planned.intents.A3 && planned.intents.A3.dir;
            assert(step === 1, 'tick ' + t + ' the straggler walks north, got ' + JSON.stringify(planned.intents.A3));
            for (let i = 0; i < members.length; i++) {
                if (members[i].room !== 'W0N2') continue;
                const dir = planned.intents[members[i].name] && planned.intents[members[i].name].dir;
                assert(!dir || dir !== 1, 'tick ' + t + ' ' + members[i].name + ' marches off while A3 is behind, dir ' + dir);
            }
        }
        for (let i = 0; i < members.length; i++) {
            const dir = planned.intents[members[i].name] && planned.intents[members[i].name].dir;
            if (!dir) continue;
            let x = members[i].x + DX[dir];
            let y = members[i].y + DY[dir];
            if (members[i].room === 'W0N1' && y <= 0) {
                members[i].room = 'W0N2';
                members[i].y = 49;
                members[i].x = x;
                continue;
            }
            members[i].x = x;
            members[i].y = y;
        }
        if (a3.room === 'W0N2' && joined < 0) joined = t;
        if (joined > 0) break;
    }
    assert(joined > 0 && joined <= 6, 'A3 reaches the leader room, tick ' + joined + ' ' + JSON.stringify(members));
}

function testDoorDoesNotPark() {
    const members = [
        {name: 'L', x: 24, y: 46, room: 'W0N2', leader: true},
        {name: 'a', x: 25, y: 46, room: 'W0N2'},
        {name: 'b', x: 24, y: 47, room: 'W0N2'},
        {name: 'c', x: 25, y: 47, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members,
        time: 20,
        sq: {phase: 'reform', since: 18, shape: 'pack', why: 'ashore', squareTicks: 2, fittingTicks: 2},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(planned.phase === 'travel' || planned.phase === 'reform', 'the landing square leaves reform, got ' + planned.phase);
    const travel = engine.plan({
        members: members,
        time: 22,
        sq: {phase: 'travel', since: 20, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(travel.phase === 'travel', 'travel stays travel, got ' + travel.phase);
    assert(travel.intents.L && travel.intents.L.dir === 1, 'the anchor steps north toward the next exit, got ' + JSON.stringify(travel.intents.L));
    const dirs = [travel.intents.L.dir, travel.intents.a.dir, travel.intents.b.dir, travel.intents.c.dir];
    assert(dirs[0] === dirs[1] && dirs[1] === dirs[2] && dirs[2] === dirs[3], 'the square shares one direction');
}

function testPhaseLatch() {
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 3, fittingTicks: 3};
    const base = {
        committed: true, edgeDepth: 20, onEdge: false, split: false, nearExit: false, squareTicks: 0,
    };
    sq = engine.stepPhase(sq, Object.assign({}, base, {square: false, squareTicks: 0}), 2);
    assert(sq.phase === 'reform' && sq.why === 'pack', 'an unformed squad assembles before travel, got ' + sq.phase + ' ' + sq.why);
    const reform = engine.stepPhase(
        {phase: 'reform', since: 1, shape: 'pack', why: 'square'},
        Object.assign({}, base, {square: true, squareTicks: 1, inDest: false, edgeDepth: 10}),
        2
    );
    assert(reform.phase === 'reform', 'one tick of square does not finish reform');
    const held = engine.stepPhase(
        {phase: 'reform', since: 1, shape: 'pack', why: 'square'},
        Object.assign({}, base, {square: true, squareTicks: 2, edgeDepth: 10}),
        3
    );
    assert(held.phase === 'travel' && held.why === 'square-held', 'two ticks of square resume travel, got ' + held.phase + ' ' + held.why);
    const file = engine.stepPhase(
        {phase: 'travel', since: 1, shape: 'file', why: 'choke'},
        Object.assign({}, base, {fittingTicks: 1, choke: true}),
        4
    );
    assert(file.shape === 'file', 'file stays file until the step has fit twice, got ' + file.shape);
}

function testRetreatLatch() {
    const staging = [
        {name: 'L', x: 25, y: 0, room: 'W0N1', leader: true},
        {name: 'a', x: 24, y: 2, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: staging,
        time: 5,
        sq: {phase: 'retreat', since: 1, shape: 'file', why: 'latched'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
    });
    assert(planned.phase === 'regroup' || planned.phase === 'exit-cross' || planned.phase === 'retreat',
        'a body on the staging door regroups inland, got ' + planned.phase);
    const leadDir = planned.intents.L && planned.intents.L.dir;
    const leadY = leadDir ? 0 + [0, -1, -1, 0, 1, 1, 1, 0, -1][leadDir] : 0;
    assert(leadDir && leadY > 0, 'the staging door steps inland, got ' + JSON.stringify(planned.intents.L));
    assert(planned.intents.L.dir !== 1, 'the body does not step back into the destination');
    const deep = engine.plan({
        members: [{name: 'L', x: 25, y: 4, room: 'W0N1', leader: true}],
        time: 8,
        sq: {phase: 'regroup', since: 6, shape: 'file', why: 'staging'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
    });
    assert(deep.phase === 'regroup', 'three inland with the latch on is regroup, got ' + deep.phase);
    assert(!deep.intents.L || deep.intents.L.dir !== 1, 'regroup does not walk back north');
    assert(shape.retreatLatch(true, true, 0, true) === true, 'the latch stays on inside the target');
    assert(shape.retreatLatch(true, false, 10, true) === true, 'leaving does not clear the latch on the next tick');
    assert(shape.retreatLatch(true, false, 30, true) === false, 'a recovered squad may leave retreat after the latch');
    assert(shape.retreatLatch(true, false, 30, true, true) === true, 'an overmatched remnant stays latched after leaving dest');
    assert(shape.retreatLatch(false, true, 0, true, false) === false, 'a remnant that can tank is not latched home');
}

function testSingleIntent() {
    const tiredThenOk = [
        {via: 'move', nested: false, rc: -11},
        {via: 'move', nested: false, rc: 0},
    ];
    assert(shape.engineIntentCount(tiredThenOk) === 1, 'ERR_TIRED then OK is one intent, got ' + shape.engineIntentCount(tiredThenOk));
    const twice = [
        {via: 'move', nested: false, rc: 0},
        {via: 'move', nested: false, rc: 0},
    ];
    assert(shape.engineIntentCount(twice) === 2, 'two OK moves are two intents');
    const wrapped = [
        {via: 'move', nested: true, rc: 0},
        {via: 'shibMove', nested: false, rc: 0},
    ];
    assert(shape.engineIntentCount(wrapped) === 1, 'a wrapped move is still one intent');
    const dropped = [
        {via: 'move', nested: false, rc: 0},
        {via: 'move', nested: false, rc: 0, later: 1},
    ];
    assert(shape.engineIntentCount(dropped) === 1, 'a dropped later move is not a second intent');
    assert(shape.dojoFault({kind: 'dir-wall', blocks: [{kind: 'wall'}], edgeExit: true}) === '',
        'an edge exit that samples as wall is not dir-wall');
    assert(shape.dojoFault({kind: 'dir-wall', blocks: [{kind: 'wall'}]}) === 'dir-wall',
        'a wall step inside the room is still dir-wall');
    assert(engine.edgeExitStep(25, 0, 1) === true, 'north off y=0 is an exit step');
    assert(engine.edgeExitStep(25, 10, 1) === false, 'north from mid-room is not an exit step');
    const names = {};
    const planned = engine.plan({
        members: [
            {name: 'L', x: 10, y: 10, room: 'W0N1', leader: true},
            {name: 'a', x: 11, y: 10, room: 'W0N1'},
            {name: 'b', x: 10, y: 11, room: 'W0N1'},
            {name: 'c', x: 11, y: 11, room: 'W0N1'},
        ],
        time: 3,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: engine.openCost(null),
        facing: 0,
    });
    const keys = Object.keys(planned.intents);
    for (let i = 0; i < keys.length; i++) {
        assert(!names[keys[i]], 'one intent per creep');
        names[keys[i]] = 1;
        const intent = planned.intents[keys[i]];
        const dirs = intent.dir ? 1 : 0;
        assert(dirs <= 1, 'a creep has at most one direction');
    }
    assert(keys.length === 4, 'each member is listed once, got ' + keys.length);
}

function testExitHoldForbidden() {
    const members = [
        {name: 'L', x: 25, y: 49, room: 'W0N2', leader: true},
        {name: 'a', x: 25, y: 48, room: 'W0N2'},
        {name: 'b', x: 25, y: 47, room: 'W0N2'},
        {name: 'c', x: 25, y: 46, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members,
        time: 4,
        sq: {phase: 'exit-cross', since: 2, shape: 'file', why: 'crossing'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: engine.openCost(null),
        facing: 0,
    });
    const lead = planned.intents.L;
    assert(lead && lead.dir && lead.dir !== 5, 'the arrival exit tile steps inland, got ' + JSON.stringify(lead));
    const ly = 49 + [0, -1, -1, 0, 1, 1, 1, 0, -1][lead.dir];
    assert(ly < 49 && ly >= 0, 'the landing is off the exit tile, y ' + ly);
    const names = ['L', 'a', 'b', 'c'];
    for (let i = 0; i < names.length; i++) {
        const intent = planned.intents[names[i]];
        const body = members[i];
        if (!intent || !intent.dir) continue;
        const nx = body.x + [0, 0, 1, 1, 1, 0, -1, -1, -1][intent.dir];
        const ny = body.y + [0, -1, -1, 0, 1, 1, 1, 0, -1][intent.dir];
        let blocked = false;
        for (let j = 0; j < members.length; j++) {
            if (members[j].name === body.name || members[j].x !== nx || members[j].y !== ny) continue;
            const other = planned.intents[members[j].name];
            const leaves = other && other.dir && (
                members[j].x + [0, 0, 1, 1, 1, 0, -1, -1, -1][other.dir] !== nx
                || members[j].y + [0, -1, -1, 0, 1, 1, 1, 0, -1][other.dir] !== ny
            );
            if (!leaves) blocked = true;
        }
        assert(!blocked, names[i] + ' does not step onto a squadmate who is staying');
    }
}

function testArrivalReform() {
    let members = [
        {name: 'L', x: 25, y: 49, room: 'W0N2', leader: true},
        {name: 'a', x: 25, y: 48, room: 'W0N2'},
        {name: 'b', x: 25, y: 47, room: 'W0N2'},
        {name: 'c', x: 25, y: 46, room: 'W0N2'},
    ];
    let sq = {phase: 'exit-cross', since: 1, shape: 'file', why: 'crossing'};
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    for (let t = 2; t < 12; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N4',
            goalRoom: 'W0N4',
            costAt: engine.openCost(null),
            facing: 0,
        });
        sq = planned.sq;
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            if (!intent || !intent.dir) continue;
            members[i].x += DX[intent.dir];
            members[i].y += DY[intent.dir];
        }
    }
    let maxY = 0;
    for (let i = 0; i < members.length; i++) if (members[i].y > maxY) maxY = members[i].y;
    assert(maxY <= 46, 'the arrival square is inland of the door, max y ' + maxY + ' ' + JSON.stringify(members));
    assert(engine.isSquare(members), 'followers square around the anchor, not a column ' + JSON.stringify(members));
    for (let i = 0; i < members.length; i++) {
        assert(members[i].y !== 0 && members[i].y !== 49 && members[i].x !== 0 && members[i].x !== 49,
            'nobody is left on an exit tile');
    }
}

function testRetreatRegroup() {
    const members = [
        {name: 'A0', x: 25, y: 2, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 1, room: 'W0N1'},
        {name: 'A2', x: 24, y: 3, room: 'W0N1'},
        {name: 'A3', x: 25, y: 3, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members,
        time: 8,
        sq: {phase: 'retreat', since: 1, shape: 'file', why: 'latched'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N4',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
    });
    assert(planned.phase === 'regroup', 'staging becomes regroup, got ' + planned.phase);
    const a1 = planned.intents.A1;
    const a1y = a1 && a1.dir ? 1 + [0, -1, -1, 0, 1, 1, 1, 0, -1][a1.dir] : 1;
    assert(a1 && a1.dir && a1y > 1, 'the body at y=1 steps inland, got ' + JSON.stringify(a1));
    const a2 = planned.intents.A2 || {dir: 0};
    if (a2.dir) {
        const nx = 24 + [0, 0, 1, 1, 1, 0, -1, -1, -1][a2.dir];
        const ny = 3 + [0, -1, -1, 0, 1, 1, 1, 0, -1][a2.dir];
        const occupied = (nx === 25 && ny === 2) || (nx === 25 && ny === 1) || (nx === 25 && ny === 3);
        assert(!occupied, 'a follower does not file onto an occupied tile, dir ' + a2.dir);
    }
    let sq = planned.sq;
    const group = members.map(function (m) { return {name: m.name, x: m.x, y: m.y, room: m.room, leader: m.leader}; });
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let phase = planned.phase;
    for (let t = 9; t < 16; t++) {
        const step = engine.plan({
            members: group,
            time: t,
            sq: sq,
            committed: true,
            retreating: true,
            latch: true,
            dest: 'W0N4',
            goalRoom: 'W0N1',
            safeRoom: 'W0N1',
            costAt: engine.openCost(null),
        });
        sq = step.sq;
        phase = step.phase;
        for (let i = 0; i < group.length; i++) {
            const intent = step.intents[group[i].name];
            if (!intent || !intent.dir) continue;
            group[i].x += DX[intent.dir];
            group[i].y += DY[intent.dir];
        }
    }
    let minDepth = 99;
    for (let i = 0; i < group.length; i++) {
        const d = engine.edgeDepth(group[i].x, group[i].y);
        if (d < minDepth) minDepth = d;
    }
    assert(phase === 'regroup', 'regroup stays latched, got ' + phase);
    assert(minDepth >= 2, 'everyone is at least 2 inland, depth ' + minDepth + ' ' + JSON.stringify(group));
    assert(engine.isSquare(group), 'the retreat squares up, ' + JSON.stringify(group));
}

// After the roll the square sits at y=1/2. Regroup must step it to depth 2
// and only then mark it squared, which is what clears the retreat latch.
function testShallowSquareInland() {
    const members = [
        {name: 'A0', x: 24, y: 1, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 1, room: 'W0N1'},
        {name: 'A2', x: 24, y: 2, room: 'W0N1'},
        {name: 'A3', x: 25, y: 2, room: 'W0N1'},
    ];
    const first = engine.plan({
        members: members,
        time: 8,
        sq: {phase: 'regroup', since: 7, shape: 'pack', why: 'inland'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(first.phase === 'regroup', 'a shallow square stays in regroup, got ' + first.phase);
    assert(!first.sq.squared, 'depth 1 is not squared');
    for (let i = 0; i < members.length; i++) {
        const intent = first.intents[members[i].name];
        assert(intent && intent.dir === 5, members[i].name + ' steps inland, got ' + JSON.stringify(intent));
        members[i].y += 1;
    }
    const second = engine.plan({
        members: members,
        time: 9,
        sq: first.sq,
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(second.sq.squared, 'depth 2 sets squared, ' + JSON.stringify(members));
    for (let i = 0; i < members.length; i++) {
        assert(engine.edgeDepth(members[i].x, members[i].y) >= 2, members[i].name + ' is still shallow');
    }
}

function testRetreatDoor() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x < 24 || x > 25) blocks.push({x: x, y: 49, kind: 'wall'});
    }
    const members = [
        {name: 'A0', x: 25, y: 46, room: 'W0N2', leader: true},
        {name: 'A1', x: 26, y: 46, room: 'W0N2'},
        {name: 'A2', x: 25, y: 47, room: 'W0N2'},
        {name: 'A3', x: 26, y: 47, room: 'W0N2'},
    ];
    let sq = {phase: 'retreat', since: 1, shape: 'pack', why: 'latched'};
    const cost = wallGrid(blocks);
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let home = false;
    for (let t = 1; t <= 12; t++) {
        const roomsBefore = {};
        for (let i = 0; i < members.length; i++) roomsBefore[members[i].room] = 1;
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            retreating: true,
            latch: true,
            dest: 'W0N2',
            goalRoom: 'W0N1',
            safeRoom: 'W0N1',
            costAt: cost,
            facing: 0,
        });
        sq = planned.sq;
        if (Object.keys(roomsBefore).length > 1) {
            assert(planned.phase !== 'regroup', 'tick ' + t + ' regroups while a body is still behind');
        }
        const dirs = [];
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name] || {dir: 0};
            if (intent.dir) dirs.push(intent.dir);
        }
        let same = true;
        for (let i = 1; i < dirs.length; i++) if (dirs[i] !== dirs[0]) same = false;
        assert(same, 'tick ' + t + ' retreat steps are one direction, got ' + JSON.stringify(planned.intents));
        for (let i = 0; i < members.length; i++) {
            const dir = planned.intents[members[i].name] && planned.intents[members[i].name].dir;
            if (!dir) continue;
            let x = members[i].x + DX[dir];
            let y = members[i].y + DY[dir];
            if (members[i].room === 'W0N2' && y >= 49) {
                members[i].room = 'W0N1';
                members[i].x = x;
                members[i].y = 0;
                continue;
            }
            members[i].x = x;
            members[i].y = y;
        }
        if (members.every(function (m) { return m.room === 'W0N1'; })) home = true;
        if (home && engine.isSquare(members)) break;
    }
    assert(home, 'retreat brings all four home, ' + JSON.stringify(members));
    assert(engine.isSquare(members), 'the squad is a square at home, ' + JSON.stringify(members));
}

function adjacent(group) {
    const rooms = Object.create(null);
    for (let i = 0; i < group.length; i++) {
        const m = group[i];
        if (!rooms[m.room]) rooms[m.room] = [];
        rooms[m.room].push(m);
    }
    const keys = Object.keys(rooms);
    for (let k = 0; k < keys.length; k++) {
        const g = rooms[keys[k]];
        for (let i = 0; i < g.length; i++) {
            for (let j = i + 1; j < g.length; j++) {
                const d = Math.max(Math.abs(g[i].x - g[j].x), Math.abs(g[i].y - g[j].y));
                if (d > 1) return false;
            }
        }
    }
    return true;
}

// A step that lands on x/y 0 or 49 enters the next room on that same tick.
// North off W0N1 (landing y <= 0) appears in W0N2 at y=49. South off W0N2
// (landing y >= 49) appears in W0N1 at y=0.
function applyNorth(members, intents, from, to) {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    for (let i = 0; i < members.length; i++) {
        const intent = intents[members[i].name];
        const dir = intent && intent.dir;
        if (!dir) continue;
        const x = members[i].x + DX[dir];
        const y = members[i].y + DY[dir];
        if (members[i].room === from && y <= 0) {
            members[i].room = to;
            members[i].x = x;
            members[i].y = 49;
            continue;
        }
        if (members[i].room === to && y >= 49) {
            members[i].room = from;
            members[i].x = x;
            members[i].y = 0;
            continue;
        }
        if (x < 0 || y < 0 || x > 49 || y > 49) continue;
        members[i].x = x;
        members[i].y = y;
    }
}

// While someone outside the destination is not stepping, nobody already
// inside may move. The plains side must not step inland first.
function assertRollHold(members, intents, destRoom) {
    const outside = [];
    const inside = [];
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        if (m.room === destRoom) inside.push(m);
        else outside.push(m);
    }
    if (!outside.length || !inside.length) return;
    let outsiderHeld = false;
    for (let i = 0; i < outside.length; i++) {
        const intent = intents[outside[i].name];
        if (!intent || !intent.dir) outsiderHeld = true;
    }
    if (!outsiderHeld) return;
    for (let i = 0; i < inside.length; i++) {
        const intent = intents[inside[i].name];
        const dir = intent && intent.dir;
        if (inside[i].y === 0 || inside[i].y === 49 || inside[i].x === 0 || inside[i].x === 49) continue;
        assert(!dir, inside[i].name + ' moved inland while ' + outside[0].name + ' is holding, dir ' + dir);
    }
}

function testLeaveEdgeNotInland() {
    const members = [
        {name: 'A0', x: 23, y: 2, room: 'W0N1', leader: true},
        {name: 'A1', x: 24, y: 3, room: 'W0N1'},
        {name: 'A2', x: 25, y: 4, room: 'W0N1'},
        {name: 'A3', x: 26, y: 5, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members,
        time: 1,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(planned.phase === 'reform', 'an unformed squad beside the exit assembles before it crosses, got ' + planned.phase + ' ' + planned.why);
    assert(planned.phase !== 'exit-cross', 'align does not start while the squad is unformed');
}

function doorWalls(lo, hi) {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x < lo || x > hi) blocks.push({x: x, y: 0, kind: 'wall'});
    }
    return wallGrid(blocks);
}

function snapshot(members) {
    return members.map(function (m) { return m.name + '@' + m.room + ':' + m.x + ',' + m.y; }).join(' ');
}

// Off-door square, then one rolling step per tick. Stepping onto y=0 enters
// the next room the same tick. Nobody holds, and the square finishes inland.
function testWideCrossSequence() {
    const members = [
        {name: 'F0', x: 24, y: 1, room: 'W0N1', leader: true},
        {name: 'F1', x: 25, y: 1, room: 'W0N1'},
        {name: 'B0', x: 24, y: 2, room: 'W0N1'},
        {name: 'B1', x: 25, y: 2, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    const seen = [];
    for (let t = 1; t <= 3; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            costAt: doorWalls(24, 25),
            facing: 0,
        });
        sq = planned.sq;
        assertRollHold(members, planned.intents, 'W0N2');
        assert(planned.phase === 'exit-cross', 'tick ' + t + ' stays in the cross, got ' + planned.phase + ' ' + planned.why);
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            assert(intent && intent.dir === 1, 'tick ' + t + ' ' + members[i].name + ' keeps stepping north, got ' + JSON.stringify(intent));
            assert(intent.action !== 'hold', 'tick ' + t + ' ' + members[i].name + ' is not held');
        }
        applyNorth(members, planned.intents, 'W0N1', 'W0N2');
        seen.push(snapshot(members));
    }
    const at = {};
    for (let i = 0; i < members.length; i++) at[members[i].name] = members[i];
    assert(seen[0] === 'F0@W0N2:24,49 F1@W0N2:25,49 B0@W0N1:24,1 B1@W0N1:25,1',
        'tick 1 transfers the front and steps the back forward, ' + seen[0]);
    assert(seen[1] === 'F0@W0N2:24,48 F1@W0N2:25,48 B0@W0N2:24,49 B1@W0N2:25,49',
        'tick 2 the back appears behind the front, ' + seen[1]);
    assert(at.F0.room === 'W0N2' && at.F0.y === 47 && at.F1.y === 47, 'front is inland, ' + seen[2]);
    assert(at.B0.room === 'W0N2' && at.B0.y === 48 && at.B1.y === 48, 'back is directly behind and off the entry edge, ' + seen[2]);
    assert(at.F0.x === 24 && at.F1.x === 25 && at.B0.x === 24 && at.B1.x === 25, 'the columns did not shuffle');
    assert(engine.isSquare(members), 'the 2x2 is inland after the third step');
    for (let i = 0; i < members.length; i++) {
        assert(members[i].y !== 0 && members[i].y !== 49, members[i].name + ' is not left on an exit');
    }
}

// Already a 2x2 on a 2-wide door. It walks onto the off-door square, then
// rolls across without a hold.
function testDoorCross() {
    const members = [
        {name: 'A0', x: 24, y: 3, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 3, room: 'W0N1'},
        {name: 'A2', x: 24, y: 4, room: 'W0N1'},
        {name: 'A3', x: 25, y: 4, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    const cost = doorWalls(24, 25);
    let trace = [];
    let offDoor = -1;
    let transferred = -1;
    let inland = -1;
    for (let t = 1; t <= 8; t++) {
        const before = members.map(function (m) { return m.room + ':' + m.y; }).join(',');
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            costAt: cost,
            facing: 0,
        });
        sq = planned.sq;
        assertRollHold(members, planned.intents, 'W0N2');
        const rooms = {};
        for (let i = 0; i < members.length; i++) rooms[members[i].room] = 1;
        const split = Object.keys(rooms).length > 1;
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            assert(intent && intent.dir, 'tick ' + t + ' ' + members[i].name + ' keeps moving, got ' + JSON.stringify(intent) + ' from ' + before);
            if (split) assert(intent.dir !== 0, 'tick ' + t + ' a split body holds');
            assert(!intent || intent.action !== 'approach', 'tick ' + t + ' is not an approach slide');
        }
        applyNorth(members, planned.intents, 'W0N1', 'W0N2');
        trace.push('t' + t + ' ' + planned.phase + ' ' + planned.why + ' ' + snapshot(members));
        const home = members.filter(function (m) { return m.room === 'W0N1'; });
        for (let i = 0; i < home.length; i++) {
            assert(home[i].y !== 0, 'nobody is left standing on the exit, ' + snapshot(members));
        }
        if (home.length === 4 && engine.isSquare(home)) {
            let minY = 49;
            let maxY = 0;
            for (let i = 0; i < home.length; i++) {
                if (home[i].y < minY) minY = home[i].y;
                if (home[i].y > maxY) maxY = home[i].y;
            }
            if (minY === 1 && maxY === 2 && offDoor < 0) offDoor = t;
        }
        const front = members.filter(function (m) { return m.room === 'W0N2' && m.y === 49; });
        const back = members.filter(function (m) { return m.room === 'W0N1' && m.y === 1; });
        if (front.length === 2 && back.length === 2 && transferred < 0) transferred = t;
        const allIn = members.every(function (m) { return m.room === 'W0N2'; });
        const clear = members.every(function (m) { return m.y !== 0 && m.y !== 49 && m.x !== 0 && m.x !== 49; });
        if (allIn && clear && engine.isSquare(members) && inland < 0) inland = t;
        if (inland > 0) break;
    }
    assert(offDoor > 0, 'the square forms one tile off the door, ' + trace.join(' | '));
    assert(transferred === offDoor + 1, 'the next step transfers the front and steps the back forward, ' + trace.join(' | '));
    assert(inland === transferred + 2, 'two more rolling steps leave an inland 2x2, ' + trace.join(' | '));
    assert(engine.isSquare(members), 'the squad finishes as a 2x2, ' + snapshot(members));
}

// A wall on the north edge of the square. The 2x2 path goes around it.
// A greedy one-step would step west, then east, and never go north.
function testBlockedTile() {
    const members = [
        {name: 'A0', x: 25, y: 20, room: 'W0N1', leader: true},
        {name: 'A1', x: 26, y: 20, room: 'W0N1'},
        {name: 'A2', x: 25, y: 21, room: 'W0N1'},
        {name: 'A3', x: 26, y: 21, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4};
    const cost = wallGrid([{x: 25, y: 19, kind: 'wall'}]);
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let cleared = -1;
    const trace = [];
    for (let t = 1; t <= 20; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            costAt: cost,
            facing: 0,
        });
        sq = planned.sq;
        const dir = planned.intents.A0 && planned.intents.A0.dir;
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            assert(intent && intent.dir === dir, 'tick ' + t + ' the square shares one step, got ' + JSON.stringify(planned.intents));
        }
        for (let i = 0; i < members.length; i++) {
            const nx = members[i].x + DX[dir];
            const ny = members[i].y + DY[dir];
            assert(!(nx === 25 && ny === 19), 'tick ' + t + ' steps onto the wall');
            members[i].x = nx;
            members[i].y = ny;
        }
        assert(engine.isSquare(members), 'tick ' + t + ' stays a square ' + JSON.stringify(members));
        trace.push(dir + '@' + members[0].x + ',' + members[0].y);
        const north = members.every(function (m) { return m.y < 19; });
        if (north && cleared < 0) cleared = t;
        if (cleared > 0) break;
    }
    assert(cleared > 0, 'the square goes north of the wall, ' + trace.join(' '));
}

function offDoorSquad(stats) {
    const extra = stats || {};
    return [
        {name: 'F0', x: 24, y: 1, room: 'W0N1', leader: true, movePower: extra.movePower, weight: extra.weight, fatigue: extra.fatigue || 0},
        {name: 'F1', x: 25, y: 1, room: 'W0N1', movePower: extra.movePower, weight: extra.weight, fatigue: extra.fatigue || 0},
        {name: 'B0', x: 24, y: 2, room: 'W0N1', movePower: extra.movePower, weight: extra.weight, fatigue: extra.fatigue || 0},
        {name: 'B1', x: 25, y: 2, room: 'W0N1', movePower: extra.movePower, weight: extra.weight, fatigue: extra.fatigue || 0},
    ];
}

function swampCost(x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
    if (y === 0 && (x < 24 || x > 25)) return 255;
    if (y === 1 && (x === 24 || x === 25)) return 5;
    return 1;
}

// A full-MOVE body adds no fatigue, so a swamp tile behind the exit still rolls.
// A heavy body would still be tired next tick, so the square waits.
// A formed square one column off a 2-wide door slides as one step.
// It does not break into per-body slot packing.
function testOffsetSquareSlides() {
    const members = [
        {name: 'A0', x: 23, y: 3, room: 'W0N1', leader: true},
        {name: 'A1', x: 24, y: 3, room: 'W0N1'},
        {name: 'A2', x: 23, y: 4, room: 'W0N1'},
        {name: 'A3', x: 24, y: 4, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    const cost = doorWalls(24, 25);
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let aligned = false;
    for (let t = 1; t <= 8; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            costAt: cost,
            facing: 0,
        });
        sq = planned.sq;
        const dir = planned.intents.A0 && planned.intents.A0.dir;
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            assert(intent && intent.dir === dir, 'tick ' + t + ' the offset square shares one step, got ' + JSON.stringify(planned.intents));
            assert(!intent || intent.action !== 'square' || intent.source === 'pack', 'tick ' + t + ' is a group step');
        }
        if (dir) {
            for (let i = 0; i < members.length; i++) {
                members[i].x += DX[dir];
                members[i].y += DY[dir];
            }
        }
        let minX = 49;
        let maxX = 0;
        let onExit = false;
        for (let i = 0; i < members.length; i++) {
            if (members[i].x < minX) minX = members[i].x;
            if (members[i].x > maxX) maxX = members[i].x;
            if (members[i].y === 0) onExit = true;
        }
        if (minX === 24 && maxX === 25 && !onExit) aligned = true;
        if (aligned) break;
    }
    assert(aligned, 'the square slides onto the door columns before the exit, ' + JSON.stringify(members));
    assert(engine.isSquare(members), 'it is still one square');
}

function testSwampRoll() {
    const light = engine.plan({
        members: offDoorSquad({movePower: 10, weight: 0}),
        time: 1,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: swampCost,
        facing: 0,
    });
    assert(light.why === 'cross' && light.intents.B0.dir === 1, 'a full-MOVE squad rolls across swamp, got ' + JSON.stringify(light.intents.B0) + ' ' + light.why);
    const heavy = engine.plan({
        members: offDoorSquad({movePower: 40, weight: 40, fatigue: 8}),
        time: 1,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: swampCost,
        facing: 0,
    });
    assert(heavy.intents.F0.dir === 0 && heavy.intents.B0.dir === 0, 'a tired square waits together, got ' + JSON.stringify(heavy.intents.B0));
    const tired = engine.plan({
        members: offDoorSquad({fatigue: 4}),
        time: 1,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(tired.intents.F0.dir === 0, 'the square waits until fatigue is 0, got ' + JSON.stringify(tired.intents.F0));
}

// The inland row across this door stays blocked. After 10 ticks the squad
// leaves that pair instead of waiting.
function swampAt(tiles) {
    const set = Object.create(null);
    for (let i = 0; i < tiles.length; i++) set[tiles[i][0] + ',' + tiles[i][1]] = 1;
    return function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (y === 0 && (x < 24 || x > 25)) return 255;
        return set[x + ',' + y] ? 5 : 1;
    };
}

function dirsOf(planned, names) {
    const out = [];
    for (let i = 0; i < names.length; i++) {
        const intent = planned.intents[names[i]];
        out.push(intent ? intent.dir : 0);
    }
    return out;
}

// Half the square on swamp, and a square sitting entirely on swamp.
// A tired body holds the whole square. That wait does not become a file.
function testSwampSquareWaits() {
    const names = ['A0', 'A1', 'A2', 'A3'];
    const half = [
        {name: 'A0', x: 24, y: 2, room: 'W0N1', leader: true, movePower: 40, weight: 40},
        {name: 'A1', x: 25, y: 2, room: 'W0N1', movePower: 40, weight: 40},
        {name: 'A2', x: 24, y: 3, room: 'W0N1', movePower: 40, weight: 40},
        {name: 'A3', x: 25, y: 3, room: 'W0N1', movePower: 40, weight: 40},
    ];
    const halfCost = swampAt([[25, 1], [26, 1], [25, 2], [26, 2]]);
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4};
    const stepped = engine.plan({
        members: half, time: 1, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: halfCost, facing: 0,
    });
    const stepDirs = dirsOf(stepped, names);
    assert(stepDirs[0] && stepDirs[0] === stepDirs[1] && stepDirs[1] === stepDirs[2] && stepDirs[2] === stepDirs[3],
        'a fresh square steps together onto half swamp, got ' + stepDirs.join(','));
    sq = stepped.sq;
    half[1].fatigue = 12;
    half[3].fatigue = 12;
    let filed = false;
    for (let t = 2; t <= 14; t++) {
        const planned = engine.plan({
            members: half, time: t, sq: sq, committed: true,
            dest: 'W0N2', goalRoom: 'W0N2', costAt: halfCost, facing: 0,
        });
        sq = planned.sq;
        const dirs = dirsOf(planned, names);
        assert(dirs[0] === 0 && dirs[1] === 0 && dirs[2] === 0 && dirs[3] === 0,
            'tick ' + t + ' the fresh column waits with the tired one, got ' + dirs.join(','));
        if (planned.shape === 'file' || planned.why === 'choke') filed = true;
    }
    assert(!filed, 'a fatigue wait does not file a 2-wide door');
    half[1].fatigue = 0;
    half[3].fatigue = 0;
    const again = engine.plan({
        members: half, time: 15, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: halfCost, facing: 0,
    });
    const againDirs = dirsOf(again, names);
    assert(againDirs[0] && againDirs[0] === againDirs[1] && againDirs[1] === againDirs[2] && againDirs[2] === againDirs[3],
        'the square steps together once fatigue is 0, got ' + againDirs.join(','));

    const full = [
        {name: 'A0', x: 22, y: 46, room: 'W0N2', leader: true, movePower: 40, weight: 40, fatigue: 6},
        {name: 'A1', x: 23, y: 46, room: 'W0N2', movePower: 40, weight: 40},
        {name: 'A2', x: 22, y: 47, room: 'W0N2', movePower: 40, weight: 40, fatigue: 6},
        {name: 'A3', x: 23, y: 47, room: 'W0N2', movePower: 40, weight: 40},
    ];
    const fullCost = swampAt([[22, 46], [23, 46], [22, 47], [23, 47], [24, 46], [24, 47]]);
    const held = engine.plan({
        members: full, time: 2, sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true, dest: 'W0N3', goalRoom: 'W0N3', costAt: fullCost, facing: 0,
    });
    const heldDirs = dirsOf(held, names);
    assert(heldDirs[0] === 0 && heldDirs[1] === 0 && heldDirs[2] === 0 && heldDirs[3] === 0,
        'a square on swamp waits for its tired members, got ' + heldDirs.join(','));
    for (let i = 0; i < full.length; i++) full[i].fatigue = 0;
    const walked = engine.plan({
        members: full, time: 3, sq: held.sq, committed: true,
        dest: 'W0N3', goalRoom: 'W0N3', costAt: fullCost, facing: 0,
    });
    const walkDirs = dirsOf(walked, names);
    assert(walkDirs[0] && walkDirs[0] === walkDirs[1] && walkDirs[1] === walkDirs[2] && walkDirs[2] === walkDirs[3],
        'the swamp square steps together when everyone is fresh, got ' + walkDirs.join(','));
}

function testFarBlockReroute() {
    const far = function (x, y) {
        if (y === 48 && (x === 24 || x === 25)) return 255;
        return 1;
    };
    let sq = {
        phase: 'exit-cross', since: 1, shape: 'pack', why: 'align',
        cross: {dir: 1, along: 24, from: 'W0N1', to: 'W0N2'},
        crossAlong: 24,
    };
    let left = false;
    for (let t = 1; t <= 12; t++) {
        const planned = engine.plan({
            members: offDoorSquad(),
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            costAt: engine.openCost(null),
            costAtFar: far,
            facing: 0,
        });
        sq = planned.sq;
        const along = sq.cross && sq.cross.along;
        const filing = planned.shape === 'file' || planned.why === 'choke';
        if (filing || (along != null && along !== 24)) left = true;
        if (t <= 10) {
            assert(!filing && (along == null || along === 24), 'tick ' + t + ' still waits on the blocked door, ' + planned.phase + ' ' + planned.why + ' along ' + along);
        }
    }
    assert(left, 'after 10 blocked ticks the squad picks another exit or files, along ' + (sq.cross && sq.cross.along));
}

// Form-up jam: two bodies on the north approach swap (23,1)<->(24,1) forever
// when yield prefers the mover's tile. The blocker must step toward its own
// slot; assignment must not lock a crossed pair that already holds slots.
function testYieldTowardOwnSlot() {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    function run(label, cost) {
        const members = [
            {name: 'lsq8712', x: 23, y: 1, room: 'W0N1', leader: true, fatigue: 0},
            {name: 'lsq8715', x: 24, y: 1, room: 'W0N1', fatigue: 0},
            {name: 'lsqA', x: 27, y: 1, room: 'W0N1', fatigue: 0},
            {name: 'lsqB', x: 27, y: 2, room: 'W0N1', fatigue: 0},
        ];
        let sq = {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'align',
            cross: {dir: 1, along: 26, from: 'W0N1', to: 'W0N2'},
        };
        const seen = Object.create(null);
        let seated = false;
        for (let t = 1; t <= 8; t++) {
            const planned = engine.plan({
                members: members, time: t, sq: sq, committed: true,
                dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
            });
            sq = planned.sq;
            const key = members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).sort().join('|');
            assert(!seen[key], label + ' oscillated at t' + t + ' ' + key + ' after t' + seen[key]);
            seen[key] = t;
            const intents = planned.intents || {};
            let moved = false;
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                const dir = intents[m.name] && intents[m.name].dir || 0;
                if (!dir) continue;
                const nx = m.x + DX[dir];
                const ny = m.y + DY[dir];
                if (ny < 0 || ny > 49 || nx < 0 || nx > 49) continue;
                m.x = nx;
                m.y = ny;
                moved = true;
            }
            const on = Object.create(null);
            for (let i = 0; i < members.length; i++) on[members[i].x + ',' + members[i].y] = 1;
            if (on['26,1'] && on['26,2'] && on['27,1'] && on['27,2']) {
                seated = true;
                break;
            }
            if (!moved) break;
        }
        assert(seated, label + ' did not seat the 2x2, '
            + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
    }
    run('open', doorWalls(26, 27));
    run('wall-column', engine.openCost(function (x, y) {
        if (x === 25 && y <= 1) return 'wall';
        if (y === 0) return (x === 26 || x === 27) ? 'plain' : 'wall';
        return 'plain';
    }));
}

// Default-map formup deadlock: swamp on the slot row makes the equal-length
// shortest path run along y=0. Search used to pick that step, the pass loop
// rejected it as edge, and nobody re-picked. Seated mates at (26,1)/(26,2),
// movers at (25,1)/(24,1) toward (27,1)/(27,2).
function testExitRowSearchMatchesFilter() {
    const prevGame = global.Game;
    const prevFind = global.FIND_CREEPS;
    const prevSites = global.FIND_CONSTRUCTION_SITES;
    const prevWall = global.TERRAIN_MASK_WALL;
    const prevSwamp = global.TERRAIN_MASK_SWAMP;
    const costs = bootW0N1([]);
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const members = [
        {name: 'lsq8890', x: 25, y: 1, room: 'W0N1', leader: true, fatigue: 0},
        {name: 'lsq8299', x: 24, y: 1, room: 'W0N1', fatigue: 0},
        {name: 'lsq8349', x: 26, y: 1, room: 'W0N1', fatigue: 0},
        {name: 'lsq8134', x: 26, y: 2, room: 'W0N1', fatigue: 0},
    ];
    let sq = {
        phase: 'exit-cross', since: 1, shape: 'pack', why: 'align',
        cross: {dir: 1, along: 26, from: 'W0N1', to: 'W0N2'},
    };
    const hist = [];
    let seated = false;
    let edgeHold = 0;
    let reversed = 0;
    for (let t = 1; t <= 12; t++) {
        const planned = engine.plan({
            members: members, time: 900 + t, sq: sq, committed: true,
            dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
            costAt: costs.hard, doorCost: costs.soft, facing: 0,
        });
        sq = planned.sq;
        const key = members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).sort().join('|');
        if (hist.length >= 2 && hist[hist.length - 2] === key && hist[hist.length - 1] !== key) reversed++;
        hist.push(key);
        const intents = planned.intents || {};
        let offSlotHeld = 0;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            const intent = intents[m.name] || {};
            const dir = intent.dir || 0;
            if (m.y === 0 || m.x === 0 || m.x === 49) {
                assert(false, 'align must not sit on an exit tile, ' + m.name + '@' + m.x + ',' + m.y);
            }
            if (!dir && intent.reason === 'edge') offSlotHeld++;
            if (!dir) continue;
            const nx = m.x + DX[dir];
            const ny = m.y + DY[dir];
            if (ny < 0 || ny > 49 || nx < 0 || nx > 49) continue;
            if (costs.hard(nx, ny) >= 255) continue;
            m.x = nx;
            m.y = ny;
        }
        if (offSlotHeld) edgeHold++;
        const on = Object.create(null);
        for (let i = 0; i < members.length; i++) on[members[i].x + ',' + members[i].y] = 1;
        if (on['26,1'] && on['26,2'] && on['27,1'] && on['27,2']) {
            seated = true;
            break;
        }
    }
    global.Game = prevGame;
    global.FIND_CREEPS = prevFind;
    global.FIND_CONSTRUCTION_SITES = prevSites;
    global.TERRAIN_MASK_WALL = prevWall;
    global.TERRAIN_MASK_SWAMP = prevSwamp;
    assert(!edgeHold, 'search must not pick an exit-row step the filter rejects, edge-holds=' + edgeHold);
    assert(reversed === 0, 'exit-row formup oscillated, reversed=' + reversed);
    assert(seated, 'W0N1 formup seats the off-door 2x2, '
        + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
}

function testNearEdgeFormProgress() {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    function lcg(seed) {
        let s = seed >>> 0;
        return function () {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            return s / 4294967296;
        };
    }
    function swampDoor(along) {
        return engine.openCost(function (x, y) {
            if (y === 0) return (x === along || x === along + 1) ? 'plain' : 'wall';
            if ((x === along || x === along + 1) && y >= 1 && y <= 2) return 'swamp';
            return 'plain';
        });
    }
    for (let seed = 1; seed <= 30; seed++) {
        const rand = lcg(seed * 997);
        const along = 24 + (seed % 4);
        const cost = swampDoor(along);
        const ax = along;
        const ay = 1;
        const slots = [
            {x: ax, y: ay}, {x: ax + 1, y: ay},
            {x: ax, y: ay + 1}, {x: ax + 1, y: ay + 1},
        ];
        const seatA = slots[seed % 4];
        const seatB = slots[(seed + 1) % 4];
        const used = Object.create(null);
        used[seatA.x + ',' + seatA.y] = 1;
        used[seatB.x + ',' + seatB.y] = 1;
        function placeLoose() {
            for (let n = 0; n < 20; n++) {
                const x = along - 3 + (rand() * 7 | 0);
                const y = 1 + (rand() * 3 | 0);
                if (x < 1 || x > 48 || y < 1 || y > 4) continue;
                if (used[x + ',' + y]) continue;
                if (cost(x, y) >= 255) continue;
                used[x + ',' + y] = 1;
                return {x: x, y: y};
            }
            return null;
        }
        const looseA = placeLoose();
        const looseB = placeLoose();
        if (!looseA || !looseB) continue;
        const members = [
            {name: 'A0', x: looseA.x, y: looseA.y, room: 'W0N1', leader: true, fatigue: 0},
            {name: 'A1', x: looseB.x, y: looseB.y, room: 'W0N1', fatigue: 0},
            {name: 'A2', x: seatA.x, y: seatA.y, room: 'W0N1', fatigue: 0},
            {name: 'A3', x: seatB.x, y: seatB.y, room: 'W0N1', fatigue: 0},
        ];
        function slotDist() {
            let sum = 0;
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                let best = 99;
                for (let s = 0; s < slots.length; s++) {
                    const d = Math.max(Math.abs(m.x - slots[s].x), Math.abs(m.y - slots[s].y));
                    if (d < best) best = d;
                }
                sum += best;
            }
            return sum;
        }
        const start = slotDist();
        let sq = {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'align',
            cross: {dir: 1, along: along, from: 'W0N1', to: 'W0N2'},
        };
        const hist = [];
        let seated = false;
        let progressed = start === 0;
        let reversed = 0;
        let best = start;
        for (let t = 1; t <= 12; t++) {
            const planned = engine.plan({
                members: members, time: t, sq: sq, committed: true,
                dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
                costAt: cost, doorCost: cost, facing: 0,
            });
            sq = planned.sq;
            const key = members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).sort().join('|');
            if (hist.length >= 2 && hist[hist.length - 2] === key && hist[hist.length - 1] !== key) reversed++;
            hist.push(key);
            const intents = planned.intents || {};
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                const dir = intents[m.name] && intents[m.name].dir || 0;
                if (!dir) continue;
                const nx = m.x + DX[dir];
                const ny = m.y + DY[dir];
                if (ny < 1 || ny > 48 || nx < 1 || nx > 48) continue;
                if (cost(nx, ny) >= 255) continue;
                m.x = nx;
                m.y = ny;
            }
            const now = slotDist();
            if (now < best) {
                best = now;
                progressed = true;
            }
            const on = Object.create(null);
            for (let i = 0; i < members.length; i++) on[members[i].x + ',' + members[i].y] = 1;
            if (on[slots[0].x + ',' + slots[0].y] && on[slots[1].x + ',' + slots[1].y]
                && on[slots[2].x + ',' + slots[2].y] && on[slots[3].x + ',' + slots[3].y]) {
                seated = true;
                progressed = true;
                break;
            }
        }
        assert(reversed <= 2, 'seed ' + seed + ' oscillated, reversed=' + reversed
            + ' end=' + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
        assert(progressed || seated, 'seed ' + seed + ' near-edge form made no progress, startDist=' + start
            + ' end=' + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
    }
}

function testNarrowExitFiles() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x !== 25) blocks.push({x: x, y: 0, kind: 'wall'});
    }
    const members = [
        {name: 'L', x: 24, y: 1, room: 'W0N1', leader: true},
        {name: 'a', x: 25, y: 1, room: 'W0N1'},
        {name: 'b', x: 24, y: 2, room: 'W0N1'},
        {name: 'c', x: 25, y: 2, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members,
        time: 3,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: wallGrid(blocks),
        facing: 0,
    });
    assert(planned.shape === 'file' || planned.why === 'choke' || planned.source === 'file',
        'a one-tile exit files, got ' + planned.phase + ' ' + planned.why + ' ' + planned.shape + ' ' + planned.source);
    assert(planned.sub !== 'cross' && planned.why !== 'cross', 'a one-tile exit is not the scripted cross');
}

function testDiagonalWideDoor() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x < 23 || x > 26) blocks.push({x: x, y: 0, kind: 'wall'});
    }
    const members = [
        {name: 'A0', x: 23, y: 2, room: 'W0N1', leader: true},
        {name: 'A1', x: 24, y: 3, room: 'W0N1'},
        {name: 'A2', x: 25, y: 4, room: 'W0N1'},
        {name: 'A3', x: 26, y: 5, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    let splitTicks = 0;
    let sawSquare = false;
    let arrivedTick = -1;
    let resquare = 99;
    const cost = wallGrid(blocks);
    for (let t = 1; t <= 40; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            costAt: cost,
            facing: 0,
        });
        sq = planned.sq;
        const names = ['A0', 'A1', 'A2', 'A3'];
        for (let i = 0; i < names.length; i++) {
            const intent = planned.intents[names[i]];
            assert(!intent || intent.source !== 'exit', 'tick ' + t + ' ' + names[i] + ' column exit ' + JSON.stringify(intent));
        }
        const rooms = {};
        for (let i = 0; i < members.length; i++) rooms[members[i].room] = 1;
        const keys = Object.keys(rooms);
        if (keys.length > 1) splitTicks++;
        const home = members.filter(function (m) { return m.room === 'W0N1'; });
        if (home.length === 4 && engine.isSquare(home)) sawSquare = true;
        applyNorth(members, planned.intents, 'W0N1', 'W0N2');
        const stillHome = members.every(function (m) { return m.room === 'W0N1'; });
        if (stillHome) {
            for (let i = 0; i < members.length; i++) {
                let near = false;
                for (let j = 0; j < members.length; j++) {
                    if (i === j) continue;
                    const d = Math.max(Math.abs(members[i].x - members[j].x), Math.abs(members[i].y - members[j].y));
                    if (d <= 1) near = true;
                }
                assert(near, 'tick ' + t + ' ' + members[i].name + ' stays within range 1 of the pack, ' + JSON.stringify(members));
            }
        }
        const allIn = members.every(function (m) { return m.room === 'W0N2'; });
        if (allIn && arrivedTick < 0) arrivedTick = t;
        if (arrivedTick > 0 && engine.isSquare(members) && resquare === 99) resquare = t - arrivedTick;
        if (resquare <= 1 && sawSquare) break;
    }
    assert(sawSquare, 'the squad packs into a 2x2 before anyone crosses, ' + JSON.stringify(members));
    assert(splitTicks <= 1, 'only one split tick, got ' + splitTicks);
    assert(resquare <= 1, 'the square is back within one tick of landing, resquare ' + resquare + ' ' + JSON.stringify(members));
}

function testPermutedSquare() {
    const members = [
        {name: 'A0', x: 25, y: 47, room: 'W0N2', leader: true},
        {name: 'A1', x: 24, y: 46, room: 'W0N2'},
        {name: 'A2', x: 25, y: 46, room: 'W0N2'},
        {name: 'A3', x: 24, y: 47, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members,
        time: 9,
        sq: {phase: 'reform', since: 8, shape: 'pack', why: 'inland'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        goal: {x: 25, y: 20, range: 1},
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(engine.isSquare(members), 'the permuted corners are still a 2x2');
    assert(planned.phase === 'engage', 'a formed square engages, got ' + planned.phase + ' ' + planned.why);
    const dirs = [];
    for (let i = 0; i < members.length; i++) {
        const intent = planned.intents[members[i].name];
        assert(intent && intent.source !== 'reform', members[i].name + ' is not given a reform step, ' + JSON.stringify(intent));
        assert(intent && intent.dir === 1, members[i].name + ' advances north with the square, got ' + JSON.stringify(intent));
        dirs.push(intent.dir);
        const nx = members[i].x + [0, 0, 1, 1, 1, 0, -1, -1, -1][intent.dir];
        const ny = members[i].y + [0, -1, -1, 0, 1, 1, 1, 0, -1][intent.dir];
        for (let j = 0; j < members.length; j++) {
            if (members[j].name === members[i].name || members[j].x !== nx || members[j].y !== ny) continue;
            const other = planned.intents[members[j].name];
            const stays = !other || !other.dir;
            assert(!stays, members[i].name + ' steps onto ' + members[j].name + ' who is holding');
        }
    }
    assert(dirs[0] === dirs[1] && dirs[1] === dirs[2] && dirs[2] === dirs[3], 'one direction for the whole square');
}

function testEngageAfterCross() {
    const members = [
        {name: 'A0', x: 24, y: 46, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 46, room: 'W0N2'},
        {name: 'A2', x: 24, y: 47, room: 'W0N2'},
        {name: 'A3', x: 25, y: 47, room: 'W0N2'},
    ];
    let sq = {phase: 'exit-cross', since: 6, shape: 'pack', why: 'step-in'};
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    for (let t = 8; t < 11; t++) {
        const planned = engine.plan({
            members: members,
            time: t,
            sq: sq,
            committed: true,
            dest: 'W0N2',
            goalRoom: 'W0N2',
            goal: {x: 25, y: 20, range: 1},
            costAt: engine.openCost(null),
            facing: 0,
        });
        sq = planned.sq;
        assert(planned.phase === 'engage', 'tick ' + t + ' engages, got ' + planned.phase + ' ' + planned.why);
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            assert(intent && intent.source !== 'reform', 'tick ' + t + ' ' + members[i].name + ' reform during engage ' + JSON.stringify(intent));
            assert(intent && intent.dir === 1, 'tick ' + t + ' ' + members[i].name + ' advances, got ' + JSON.stringify(intent));
        }
        for (let i = 0; i < members.length; i++) {
            members[i].x += DX[1];
            members[i].y += DY[1];
        }
        assert(engine.isSquare(members), 'the square stays a square at t' + t + ' ' + JSON.stringify(members));
    }
    assert(members[0].y === 43, 'three engage steps close on the target, y ' + members[0].y);
}

// The transition step can drop the back rank onto swamp. Until that fatigue
// is gone, the front stays on the arrival edge and nobody crosses alone.
function testRollFatigueHold() {
    const members = [
        {name: 'F0', x: 24, y: 1, room: 'W0N1', leader: true},
        {name: 'F1', x: 25, y: 1, room: 'W0N1'},
        {name: 'B0', x: 24, y: 2, room: 'W0N1'},
        {name: 'B1', x: 25, y: 2, room: 'W0N1'},
    ];
    const names = ['F0', 'F1', 'B0', 'B1'];
    const cost = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (y === 0 && (x < 24 || x > 25)) return 255;
        if (x === 25 && y === 1) return 5;
        return 1;
    };
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    const first = engine.plan({
        members: members, time: 1, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    const firstDirs = dirsOf(first, names);
    assert(firstDirs[0] === 1 && firstDirs[1] === 1 && firstDirs[2] === 1 && firstDirs[3] === 1,
        'a swamp landing does not block the start of the roll, got ' + firstDirs.join(','));
    sq = first.sq;
    applyNorth(members, first.intents, 'W0N1', 'W0N2');
    let tired = null;
    for (let i = 0; i < members.length; i++) {
        if (members[i].room === 'W0N1' && members[i].x === 25 && members[i].y === 1) tired = members[i];
    }
    assert(tired, 'the back column stepped onto the swamp, ' + snapshot(members));
    tired.fatigue = 230;
    let filed = false;
    for (let t = 2; t <= 12; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq, committed: true,
            dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
        });
        sq = planned.sq;
        assertRollHold(members, planned.intents, 'W0N2');
        const dirs = dirsOf(planned, names);
        assert(dirs[0] === 1 && dirs[1] === 1 && dirs[2] === 0 && dirs[3] === 0,
            'tick ' + t + ' the edge steps off the exit and the 2x2 waits for the tired body, got ' + dirs.join(','));
        assert(planned.phase === 'exit-cross' && planned.shape !== 'file' && planned.why !== 'choke',
            'tick ' + t + ' a fatigue hold stays in the roll, got ' + planned.phase + ' ' + planned.why);
        if ((planned.sq.stall || 0) > 0) filed = true;
        const front = members.filter(function (m) { return m.room === 'W0N2'; });
        const back = members.filter(function (m) { return m.room === 'W0N1'; });
        assert(front.length === 2 && front[0].y === 49 && front[1].y === 49, 'the front stays on the arrival edge');
        assert(back.length === 2 && back[0].y === 1 && back[1].y === 1, 'the back stays put');
    }
    assert(!filed, 'the fatigue hold does not tick the stall clock');
    tired.fatigue = 0;
    const resume = engine.plan({
        members: members, time: 13, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    const resumeDirs = dirsOf(resume, names);
    assert(resumeDirs[0] === 1 && resumeDirs[1] === 1 && resumeDirs[2] === 1 && resumeDirs[3] === 1,
        'the roll resumes together when fatigue is 0, got ' + resumeDirs.join(','));
}

// A wider door with one plains pair and one swamp pair uses the plains pair.
function testPlainsDoor() {
    const members = [
        {name: 'A0', x: 24, y: 10, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 10, room: 'W0N1'},
        {name: 'A2', x: 24, y: 11, room: 'W0N1'},
        {name: 'A3', x: 25, y: 11, room: 'W0N1'},
    ];
    const cost = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (y === 0 && (x < 20 || x > 27)) return 255;
        if ((y === 1 || y === 2) && (x === 24 || x === 25)) return 5;
        return 1;
    };
    const planned = engine.plan({
        members: members, time: 1, sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    assert(planned.goal && planned.goal.x === 22 && planned.goal.y === 1,
        'the door uses the plains pair, goal ' + JSON.stringify(planned.goal));
}

// Front pair at the door, trailers still south of a 1-wide swamp gap.
// The squad stays in file and the trailers keep stepping through it.
function testGapKeepsFile() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x !== 25) blocks.push({x: x, y: 18, kind: 'wall'});
        else blocks.push({x: x, y: 18, kind: 'swamp'});
    }
    const members = [
        {name: 'A0', x: 25, y: 4, room: 'W0N1', leader: true},
        {name: 'A1', x: 26, y: 4, room: 'W0N1'},
        {name: 'A2', x: 24, y: 19, room: 'W0N1'},
        {name: 'A3', x: 25, y: 19, room: 'W0N1'},
    ];
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let sq = {
        phase: 'exit-cross', since: 1, shape: 'pack', why: 'align',
        cross: {dir: 1, along: 24, from: 'W0N1', to: 'W0N2'},
    };
    let through = false;
    for (let t = 1; t <= 40; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq, committed: true,
            dest: 'W0N2', goalRoom: 'W0N2', costAt: wallGrid(blocks), facing: 0,
        });
        sq = planned.sq;
        const trailers = members.filter(function (m) { return m.name === 'A2' || m.name === 'A3'; });
        const stuck = trailers.filter(function (m) { return m.y >= 18; });
        if (!stuck.length) {
            through = true;
            break;
        }
        const behind = trailers.filter(function (m) { return m.y > 18; });
        assert(planned.phase !== 'exit-cross' && planned.shape === 'file',
            'tick ' + t + ' stays in file while someone is behind the gap, got ' + planned.phase + ' ' + planned.shape + ' ' + planned.why);
        let moving = 0;
        for (let i = 0; i < behind.length; i++) {
            const intent = planned.intents[behind[i].name];
            if (intent && intent.dir) moving++;
            assert(!intent || intent.source !== 'pack',
                'tick ' + t + ' ' + behind[i].name + ' is not packed, got ' + JSON.stringify(intent));
        }
        if (behind.length) {
            assert(moving > 0, 'tick ' + t + ' a body behind the gap steps, ' + snapshot(members) + ' ' + JSON.stringify(planned.intents));
        }
        for (let i = 0; i < members.length; i++) {
            const intent = planned.intents[members[i].name];
            const dir = intent && intent.dir;
            if (!dir) continue;
            members[i].x += DX[dir];
            members[i].y += DY[dir];
        }
    }
    assert(through, 'both trailers get through the 1-wide gap, ' + snapshot(members));
}

// Fatigue from a swamp landing can be invisible for one tick. That tick
// still holds the whole roll, including the plains side already in dest.
function testLateSwampHold() {
    const heavy = {movePower: 40, weight: 40};
    const members = [
        {name: 'F0', x: 24, y: 1, room: 'W0N1', leader: true, movePower: heavy.movePower, weight: heavy.weight},
        {name: 'F1', x: 25, y: 1, room: 'W0N1', movePower: heavy.movePower, weight: heavy.weight},
        {name: 'B0', x: 24, y: 2, room: 'W0N1', movePower: heavy.movePower, weight: heavy.weight},
        {name: 'B1', x: 25, y: 2, room: 'W0N1', movePower: heavy.movePower, weight: heavy.weight},
    ];
    const names = ['F0', 'F1', 'B0', 'B1'];
    const cost = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (y === 0 && (x < 24 || x > 25)) return 255;
        if (x === 25 && (y === 1 || y === 2)) return 5;
        return 1;
    };
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    const start = engine.plan({
        members: members, time: 1, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    const startDirs = dirsOf(start, names);
    assert(startDirs[0] === 1 && startDirs[1] === 1 && startDirs[2] === 1 && startDirs[3] === 1,
        'the roll still starts onto swamp, got ' + startDirs.join(','));
    sq = start.sq;
    applyNorth(members, start.intents, 'W0N1', 'W0N2');
    const late = engine.plan({
        members: members, time: 2, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    assertRollHold(members, late.intents, 'W0N2');
    const lateDirs = dirsOf(late, names);
    assert(lateDirs[0] === 1 && lateDirs[1] === 1 && lateDirs[2] === 0 && lateDirs[3] === 0,
        'the arrival edge steps off before swamp fatigue shows, got ' + lateDirs.join(','));
    const fronts = members.filter(function (m) { return m.room === 'W0N2'; });
    assert(fronts.length === 2 && fronts[0].y === 49 && fronts[1].y === 49, 'dest members stay on the landing row');
    sq = late.sq;
    for (let i = 0; i < members.length; i++) {
        if (members[i].room === 'W0N1' && members[i].x === 25) members[i].fatigue = 200;
    }
    const tired = engine.plan({
        members: members, time: 3, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    const tiredDirs = dirsOf(tired, names);
    assert(tiredDirs[0] === 1 && tiredDirs[1] === 1 && tiredDirs[3] === 0,
        'visible swamp fatigue holds the tired body, the fresh rear still follows, got ' + tiredDirs.join(','));
    for (let i = 0; i < members.length; i++) members[i].fatigue = 0;
    const resume = engine.plan({
        members: members, time: 4, sq: tired.sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: cost, facing: 0,
    });
    const resumeDirs = dirsOf(resume, names);
    assert(resumeDirs[0] === 1 && resumeDirs[1] === 1 && resumeDirs[2] === 1 && resumeDirs[3] === 1,
        'they step together once everyone can move, got ' + resumeDirs.join(','));
}

// An unformed squad in open ground packs before it travels.
function testOpenPack() {
    const members = [
        {name: 'A0', x: 20, y: 20, room: 'W0N1', leader: true},
        {name: 'A1', x: 23, y: 22, room: 'W0N1'},
        {name: 'A2', x: 21, y: 24, room: 'W0N1'},
        {name: 'A3', x: 24, y: 21, room: 'W0N1'},
    ];
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    let packed = false;
    for (let t = 1; t <= 8; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq, committed: true,
            dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
        });
        sq = planned.sq;
        assert(planned.shape !== 'file' && planned.why !== 'choke',
            'tick ' + t + ' open ground does not file, got ' + planned.shape + ' ' + planned.why);
        for (let i = 0; i < members.length; i++) {
            const dir = planned.intents[members[i].name] && planned.intents[members[i].name].dir;
            if (!dir) continue;
            members[i].x += DX[dir];
            members[i].y += DY[dir];
        }
        if (engine.isSquare(members)) {
            packed = true;
            break;
        }
    }
    assert(packed, 'an unformed squad packs within 8 open ticks, ' + JSON.stringify(members));
}

// After the last body clears a narrow gap, the lead stops and the squad reforms.
function testReformAfterGap() {
    const members = [
        {name: 'A0', x: 25, y: 10, room: 'W0N1', leader: true},
        {name: 'A1', x: 26, y: 10, room: 'W0N1'},
        {name: 'A2', x: 24, y: 14, room: 'W0N1'},
        {name: 'A3', x: 27, y: 15, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members, time: 4,
        sq: {phase: 'travel', since: 1, shape: 'file', why: 'choke', gapped: 1},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
    });
    assert(planned.shape === 'pack' && planned.why === 'reform',
        'clear of the gap, the squad reforms, got ' + planned.shape + ' ' + planned.why);
    const lead = planned.intents.A0;
    assert(lead && lead.dir !== 1 && lead.dir !== 2 && lead.dir !== 8,
        'the lead does not keep marching, got ' + JSON.stringify(lead));
}

function testDefenseMoves() {
    const model = {n: 10, lo: 0, cl: 90, he: 0, la: 0, sp: 10, al: 0, ss: 100, ak: 80, hl: 10, rg: 1, md: 120, rd: 0, rp: 0, rx: -1, ry: -1};
    const members = [
        {name: 'nw', id: 'nw', x: 20, y: 20, hits: 400, hitsMax: 1000, heal: 0, tough: 0, leader: true},
        {name: 'ne', id: 'ne', x: 21, y: 20, hits: 1000, hitsMax: 1000, heal: 0, tough: 0},
        {name: 'sw', id: 'sw', x: 20, y: 21, hits: 1000, hitsMax: 1000, heal: 0, tough: 0},
        {name: 'se', id: 'se', x: 21, y: 21, hits: 1000, hitsMax: 1000, heal: 0, tough: 400},
    ];
    const towers = [{x: 10, y: 20, mult: 1}];
    const face = engine.defenseIntents(members, model, towers, [], function () { return true; });
    assert(face && face.intents && face.kind !== 'slip', 'a damaged front rotates off the fire, got ' + JSON.stringify(face));
    assert(face.intents.se && face.intents.se.dir, 'the tough body is part of the turn, got ' + JSON.stringify(face.intents.se));
    members[0].fatigue = 4;
    const held = engine.defenseIntents(members, model, towers, [], function () { return true; });
    assert(held && !held.intents && held.why === 'fatigue', 'fatigue holds the whole square, got ' + JSON.stringify(held));
    members[0].fatigue = 0;
    const melee = [{x: 18, y: 18, melee: 200, ranged: 0, fatigue: 0}];
    const slip = engine.defenseIntents(members, model, [], melee, function () { return true; });
    assert(slip && slip.kind === 'slip' && slip.dir === 3,
        'the square side-slips off the melee as one step, got ' + JSON.stringify(slip && {kind: slip.kind, dir: slip.dir}));
}

// Parked square from tower-sideslip default: W0N2 A0 24,17 A1 25,17 A2 24,18
// A3 25,18, fat 0. A tower due west past range 20 makes damage flat, so the
// four candidates are toward, retreat, toward, and no-gain. The no-gain step
// is still legal. Blocking it leaves the retreat step. Walling every step
// rotates. The square does not hold.
function testTowerSideSlip() {
    const model = {n: 10, lo: 0, cl: 90, he: 0, la: 0, sp: 0, al: 0, ss: 100, ak: 0, hl: 0, rg: 3, md: 0, rd: 0, rp: 0, rx: -1, ry: -1};
    const tower = [{x: 2, y: 18, mult: 1}];
    function squad() {
        return [
            {name: 'A0', id: 'A0', x: 24, y: 17, hits: 1000, hitsMax: 1000, heal: 0, tough: 0, leader: true, fatigue: 0},
            {name: 'A1', id: 'A1', x: 25, y: 17, hits: 1000, hitsMax: 1000, heal: 0, tough: 0, fatigue: 0},
            {name: 'A2', id: 'A2', x: 24, y: 18, hits: 1000, hitsMax: 1000, heal: 0, tough: 0, fatigue: 0},
            {name: 'A3', id: 'A3', x: 25, y: 18, hits: 1000, hitsMax: 1000, heal: 0, tough: 0, fatigue: 0},
        ];
    }
    const names = ['A0', 'A1', 'A2', 'A3'];
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const open = function () { return true; };
    const first = engine.defenseIntents(squad(), model, tower, [], open);
    const dirs = names.map(function (n) { return first.intents && first.intents[n] && first.intents[n].dir; });
    assert(first.kind === 'slip' && first.tier === 'lateral' && dirs[0] === 1 && dirs.every(function (d) { return d === 1; }),
        'flat tower focus takes the no-gain lateral, got ' + JSON.stringify({kind: first.kind, tier: first.tier, why: first.why, dirs: dirs}));
    const moving = squad();
    let parked = 0;
    for (let t = 0; t < 8; t++) {
        const planned = engine.defenseIntents(moving, model, tower, [], open);
        const step = planned.intents && planned.intents.A0 && planned.intents.A0.dir;
        if (!step || planned.kind !== 'slip') parked++;
        else {
            for (let i = 0; i < moving.length; i++) {
                const dir = planned.intents[moving[i].name].dir;
                assert(dir === step, 'tick ' + t + ' the square shares one step');
                moving[i].x += DX[dir];
                moving[i].y += DY[dir];
            }
        }
        const xs = moving.map(function (m) { return m.x; });
        const ys = moving.map(function (m) { return m.y; });
        assert(Math.max.apply(null, xs) - Math.min.apply(null, xs) === 1
            && Math.max.apply(null, ys) - Math.min.apply(null, ys) === 1,
            'tick ' + t + ' stays a 2x2 ' + JSON.stringify(moving));
    }
    assert(parked === 0, 'the parked square keeps slipping, parked ticks ' + parked);
    const cy = (moving[0].y + moving[1].y + moving[2].y + moving[3].y) / 4;
    assert(Math.abs(cy - 17.5) >= 2, 'eight slips move the centroid by at least 2, y ' + cy);
    const around = engine.defenseIntents(squad(), model, tower, [], function (x, y) { return y !== 16; });
    assert(around.kind === 'slip' && around.dir && around.dir !== 1,
        'blocking the lateral still slips, got ' + JSON.stringify({kind: around.kind, dir: around.dir, why: around.why}));
    const boxed = engine.defenseIntents(squad(), model, tower, [], function () { return false; });
    const spin = names.map(function (n) { return boxed.intents && boxed.intents[n] && boxed.intents[n].dir; });
    assert(boxed.kind && boxed.kind !== 'slip' && spin.every(function (d) { return d; }),
        'a walled square rotates instead of holding, got ' + JSON.stringify({kind: boxed.kind, dirs: spin}));
}

// Local towers pull the square sideways inside the room. A critical squad
// still takes the exit. A healthy one does not.
// Retreat-path seed 30: after reform-timeout the file was aiming at 25,47,
// which was already occupied, so every body held just off the south door.
function testRetreatFileExit() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x < 23 || x > 26) blocks.push({x: x, y: 49, kind: 'wall'});
    }
    for (let x = 28; x <= 30; x++) {
        blocks.push({x: x, y: 47, kind: 'wall'});
        blocks.push({x: x, y: 48, kind: 'wall'});
    }
    const cost = wallGrid(blocks);
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const members = [
        {name: 'A0', x: 25, y: 47, room: 'W0N2', leader: true},
        {name: 'A1', x: 26, y: 46, room: 'W0N2'},
        {name: 'A2', x: 27, y: 47, room: 'W0N2'},
        {name: 'A3', x: 28, y: 46, room: 'W0N2'},
    ];
    let sq = {phase: 'travel', since: 17, reformGaveUp: 1, shape: 'file', why: 'reform-timeout'};
    let home = false;
    let bounced = false;
    let squareBefore = false;
    let rolled = false;
    let landed = 0;
    let squareAfter = 0;
    for (let t = 18; t <= 40 && !(landed && t > landed + 2); t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq,
            committed: true, retreating: true, latch: true,
            dest: 'W0N2', goalRoom: 'W0N1', safeRoom: 'W0N1',
            costAt: cost, facing: 0,
        });
        engine.guardCombatExit(planned.intents, members, 'W0N2', 'W0N1', 5);
        const stillHere = members.every(function (m) { return m.room === 'W0N2'; });
        const dirsNow = members.map(function (m) { return planned.intents[m.name] && planned.intents[m.name].dir; });
        if (stillHere && engine.isSquare(members) && members.every(function (m) { return m.y <= 48; })) squareBefore = true;
        if (stillHere && engine.isSquare(members) && dirsNow.every(function (d) { return d === 5; })) rolled = true;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            const step = planned.intents[m.name] || {};
            const dir = step.dir || 0;
            if (step.reason === 'together' && (dir === 1 || dir === 2 || dir === 8) && m.y >= 47) bounced = true;
            if (!dir) continue;
            const nx = m.x + DX[dir];
            const ny = m.y + DY[dir];
            if (m.room === 'W0N2' && ny >= 49) {
                m.room = 'W0N1';
                m.y = 0;
                m.x = nx;
                continue;
            }
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            if (cost(nx, ny) >= 255) continue;
            m.x = nx;
            m.y = ny;
        }
        sq = planned.sq;
        home = members.every(function (m) { return m.room === 'W0N1'; });
        if (home && !landed) landed = t;
        if (landed && !squareAfter && engine.isSquare(members)) squareAfter = t;
    }
    assert(!bounced, 'the exit guard does not pull a staging file back north');
    assert(squareBefore, 'seed 30 is a 2x2 before it steps onto the door');
    assert(rolled, 'seed 30 uses the formed exit roll');
    assert(home && squareAfter && squareAfter <= landed + 2,
        'seed 30 is a 2x2 within 2 ticks of landing, landed ' + landed + ' square ' + squareAfter + ' ' + members.map(function (m) {
        return m.room + ':' + m.x + ',' + m.y;
    }).join(' '));
    const formed = [
        {name: 'A0', x: 24, y: 47, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 47, room: 'W0N2'},
        {name: 'A2', x: 24, y: 48, room: 'W0N2'},
        {name: 'A3', x: 25, y: 48, room: 'W0N2'},
    ];
    const roll = engine.plan({
        members: formed, time: 5,
        sq: {phase: 'retreat', since: 1, shape: 'pack', why: 'latched'},
        committed: true, retreating: true, latch: true,
        dest: 'W0N2', goalRoom: 'W0N1', safeRoom: 'W0N1',
        costAt: cost, facing: 0,
    });
    engine.guardCombatExit(roll.intents, formed, 'W0N2', 'W0N1', 5);
    const dirs = formed.map(function (m) { return roll.intents[m.name] && roll.intents[m.name].dir; });
    assert(roll.phase === 'exit-cross' && dirs.every(function (d) { return d === 5; }),
        'a formed square still rolls south together, ' + roll.phase + ' ' + dirs.join(','));
    const pull = engine.plan({
        members: formed, time: 6,
        sq: {phase: 'engage', since: 1, shape: 'pack', why: 'in-dest'},
        committed: true, intent: 'pullback',
        dest: 'W0N2', goalRoom: 'W0N2',
        costAt: cost, facing: 0,
        pullback: {towers: [{x: 25, y: 20}], threats: [], heal: 200},
    });
    const pullDir = pull.intents.A2 && pull.intents.A2.dir;
    assert(pull.phase !== 'exit-cross' && pullDir !== 5,
        'pullback on the door does not take the exit roll, ' + pull.phase + ' dir ' + pullDir);
}

// Unformed squad wedged beside a wall. Reform timed out, so travel has to
// walk toward the exit instead of holding on slots nobody can enter.
function testBlockedTileReform() {
    const members = [
        {name: 'A0', x: 25, y: 24, room: 'W0N1', leader: true},
        {name: 'A1', x: 26, y: 24, room: 'W0N1'},
        {name: 'A2', x: 27, y: 24, room: 'W0N1'},
        {name: 'A3', x: 26, y: 25, room: 'W0N1'},
    ];
    const cost = wallGrid([{x: 24, y: 22, kind: 'wall'}]);
    const planned = engine.plan({
        members: members,
        time: 20,
        sq: {phase: 'reform', since: 1, reformSince: 1, shape: 'pack', why: 'pack'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: cost,
        facing: 0,
    });
    assert(planned.phase === 'travel' && planned.why === 'reform-timeout',
        'a failed reform becomes travel, got ' + planned.phase + ' ' + planned.why);
    let north = 0;
    let holds = 0;
    for (let i = 0; i < members.length; i++) {
        const step = planned.intents[members[i].name] || {};
        if (!step.dir) holds++;
        if (step.dir === 1 || step.dir === 2 || step.dir === 8) north++;
    }
    assert(holds < 4 && north > 0,
        'after reform-timeout the squad marches to the exit, north ' + north + ' holds ' + holds);
    const start = [
        {name: 'A0', x: 24, y: 23, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 24, room: 'W0N1'},
        {name: 'A2', x: 26, y: 25, room: 'W0N1'},
        {name: 'A3', x: 27, y: 26, room: 'W0N1'},
    ];
    const forming = engine.plan({
        members: start,
        time: 2,
        sq: {phase: 'travel', since: 0, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: cost,
        facing: 0,
    });
    const anchor = forming.sq && forming.sq.reform;
    assert(forming.phase === 'reform' && anchor && !(anchor.ax === 24 && anchor.ay === 22),
        'reform does not sit the quad on the wall, ' + JSON.stringify(anchor));
    let moving = 0;
    for (let i = 0; i < start.length; i++) {
        const step = forming.intents[start[i].name];
        if (step && step.dir) moving++;
    }
    assert(moving > 0, 'the diagonal still steps into a reachable 2x2');
}

function testInRoomPullback() {
    const members = [
        {name: 'A0', x: 20, y: 25, room: 'W0N2', leader: true},
        {name: 'A1', x: 21, y: 25, room: 'W0N2'},
        {name: 'A2', x: 20, y: 26, room: 'W0N2'},
        {name: 'A3', x: 21, y: 26, room: 'W0N2'},
    ];
    const stayed = engine.plan({
        members: members, time: 3,
        sq: {phase: 'retreat', since: 1, shape: 'pack', why: 'latched'},
        committed: true, retreating: true, latch: true,
        dest: 'W0N2', goalRoom: 'W0N1', safeRoom: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
        pullback: {towers: [{x: 40, y: 25}], threats: []},
    });
    const dir = stayed.intents.A0 && stayed.intents.A0.dir;
    assert(stayed.goal && stayed.goal.y >= 45,
        'a retreat home aims at the staging exit, not a safe tile in the target, ' + JSON.stringify(stayed.goal));
    assert(dir === 4 || dir === 5 || dir === 6, 'the retreat steps toward the staging exit, dir ' + dir);
    const here = engine.plan({
        members: members, time: 4,
        sq: {phase: 'engage', since: 1, shape: 'pack', why: 'in-dest'},
        committed: true, retreating: false,
        dest: 'W0N2', goalRoom: 'W0N2',
        costAt: engine.openCost(null), facing: 0,
        pullback: {towers: [{x: 40, y: 25}], threats: []},
    });
    const inDir = here.intents.A0 && here.intents.A0.dir;
    assert(here.goal && Math.max(Math.abs(here.goal.x - 40), Math.abs(here.goal.y - 25)) > 20,
        'while the goal is still this room, the far quiet tile wins, ' + JSON.stringify(here.goal));
    assert(inDir && inDir !== 3 && inDir !== 4, 'in-room pullback steps away from the tower, dir ' + inDir);
    const boxed = engine.plan({
        members: members, time: 5,
        sq: {phase: 'retreat', since: 1, shape: 'pack', why: 'latched'},
        committed: true, retreating: true, latch: true,
        dest: 'W0N2', goalRoom: 'W0N1', safeRoom: 'W0N1',
        costAt: engine.openCost(null), facing: 0,
        pullback: {towers: [{x: 10, y: 10}, {x: 10, y: 40}, {x: 40, y: 10}, {x: 40, y: 40}], threats: []},
    });
    const exitDir = boxed.intents.A0 && boxed.intents.A0.dir;
    assert(boxed.goal && boxed.goal.y >= 45, 'with no safe tile the squad aims at the exit, ' + JSON.stringify(boxed.goal));
    assert(exitDir === 4 || exitDir === 5 || exitDir === 6, 'with no safe tile the squad steps out, dir ' + exitDir);
    const under = engine.plan({
        members: members, time: 6,
        sq: {phase: 'retreat', since: 1, shape: 'pack', why: 'pullback'},
        committed: true, intent: 'pullback',
        dest: 'W0N2', goalRoom: 'W0N2',
        costAt: engine.openCost(null), facing: 0,
        pullback: {towers: [{x: 40, y: 25}], threats: [], heal: 200},
    });
    const underDir = under.intents.A0 && under.intents.A0.dir;
    assert(under.sq && under.sq.park && under.sq.park.hold === 1 && under.sq.park.dps < under.sq.park.heal,
        'a tile already under heal holds, ' + JSON.stringify(under.sq && under.sq.park));
    assert(!underDir, 'holding under heal does not step toward the exit, dir ' + underDir);
    const walking = engine.plan({
        members: members, time: 7,
        sq: {phase: 'retreat', since: 1, shape: 'pack', why: 'pullback'},
        committed: true, intent: 'pullback',
        dest: 'W0N2', goalRoom: 'W0N2',
        costAt: engine.openCost(null), facing: 0,
        pullback: {towers: [{x: 30, y: 25}], threats: [], heal: 200},
    });
    const walkDir = walking.intents.A0 && walking.intents.A0.dir;
    assert(walking.goal && walking.goal.x < 20 && walking.goal.x > 5,
        'the pullback stops at the first tile under heal, ' + JSON.stringify(walking.goal));
    assert(walkDir === 7 || walkDir === 8 || walkDir === 6,
        'the square steps away while the next tile is still hot, dir ' + walkDir);
    const partial = {
        A0: {dir: 5}, A1: {dir: 5}, A2: {dir: 5}, A3: {dir: 0},
    };
    const split = [
        {name: 'A0', x: 24, y: 49, room: 'W0N2'},
        {name: 'A1', x: 25, y: 49, room: 'W0N2'},
        {name: 'A2', x: 24, y: 48, room: 'W0N2'},
        {name: 'A3', x: 25, y: 47, room: 'W0N2'},
    ];
    engine.guardCombatExit(partial, split, 'W0N2', 'W0N1');
    assert(partial.A0.reason === 'together' && partial.A1.reason === 'together',
        'a retreat that parks two on the exit is pulled inland, ' + JSON.stringify(partial));
    const bounced = {
        A0: {dir: 5}, A1: {dir: 5},
        A2: {dir: 1}, A3: {dir: 1},
    };
    const across = [
        {name: 'A0', x: 24, y: 49, room: 'W0N2'},
        {name: 'A1', x: 25, y: 49, room: 'W0N2'},
        {name: 'A2', x: 24, y: 0, room: 'W0N1'},
        {name: 'A3', x: 25, y: 0, room: 'W0N1'},
    ];
    engine.squadStep(bounced, across, {
        dest: 'W0N2', safeRoom: 'W0N1', goalRoom: 'W0N1', exitDir: 5, retreating: true,
    });
    assert(bounced.A2.reason === 'roll-in' && bounced.A2.dir === 5,
        'bodies already home do not step back into the fight, ' + JSON.stringify(bounced));

    assert(engine.chooseIntent({hurt: true, inDest: true, kite: true}) === 'pullback', 'tower focus with a step out is pullback');
    assert(engine.chooseIntent({hurt: true, inDest: true, kite: false}) === 'retreat', 'damage outside tower focus is a home retreat');
    assert(engine.chooseIntent({
        intent: 'pullback', retreating: true, hurt: true, kite: false, pinned: false, recovered: false,
    }) === 'pullback', 'incoming cannot turn a pullback into a retreat');
    assert(engine.chooseIntent({intent: 'pullback', healed95: true, underHeal: true, outOfRange: true, pulled: true, recentDamage: false, age: 8}) === '',
        '95% and quiet on a tile under heal re-engages');
    assert(engine.chooseIntent({inDest: true, damageOverHeal: true}) === 'pullback',
        'damage above heal leaves engage for pullback');
    assert(engine.chooseIntent({intent: 'pullback', healed: true, canTank: true, pulled: false}) === 'pullback',
        'pullback keeps its step until the square has moved away');
    assert(engine.chooseIntent({intent: 'pullback', healed: false, canTank: false, pulled: true}) === 'pullback',
        'a pullback holds while the squad is still healing');
    assert(engine.chooseIntent({intent: 'pullback', healed95: true, underHeal: true, pulled: true, outOfRange: true, age: 8}) === '',
        'out of tower range and at 95% re-engages');
    assert(engine.chooseIntent({intent: 'pullback', canTank: true, pulled: true, healed: false, outOfRange: true, healCoversFight: false}) === 'pullback',
        'tanking the quiet tile does not re-engage at low HP');
    assert(engine.chooseIntent({intent: 'pullback', healed95: true, underHeal: true, pulled: true, holdEngage: true, inDest: true, damageOverHeal: true, age: 8}) === '',
        'a cleared pullback does not re-enter on the same facts');
    assert(engine.chooseIntent({holdEngage: true, inDest: true, damageOverHeal: true}) === '',
        're-engage wins over a fresh damage check');
    assert(engine.chooseIntent({intent: 'retreat', inDest: true, latch: true, kite: true, damageOverHeal: true, underFire: true}) === 'retreat',
        'a latched home retreat beats in-room pullback');
    assert(engine.chooseIntent({intent: 'retreat', inDest: true, latch: true, hurt: true, underFire: true, retreating: true}) === 'retreat',
        'retreat-home stays ahead of a fresh pullback');
    assert(engine.chooseIntent({intent: 'retreat', inDest: true, latch: true, hurt: true, underFire: true, doorRetreat: true}) === 'retreat',
        'the home-door band still retreats');
    assert(engine.chooseIntent({intent: 'pullback', inDest: true, holdTimeout: true, healed: false, canTank: false, pulled: false}) === 'pullback',
        'a quiet hold keeps pulling back until heal covers or they are out of range');
    assert(engine.chooseIntent({intent: 'pullback', inDest: true, holding: true, healed95: true, underHeal: true, outOfRange: true, age: 8}) === '',
        '95% out of range re-engages');
    assert(engine.chooseIntent({intent: 'pullback', inDest: true, pulled: true, healCoversFight: true, healed95: false, recentDamage: false, age: 8}) === 'pullback',
        'covering the quiet tile does not re-engage below 95%');
    assert(engine.chooseIntent({
        intent: 'pullback', inDest: true, outOfRange: true, healed: false, pulled: true,
        healCovers: true, healCoversFight: false, recentDamage: false, age: 8,
    }) === 'pullback', '20% HP out of range does not re-engage');
    assert(engine.chooseIntent({
        intent: 'pullback', inDest: true, outOfRange: true, healed95: true, underHeal: true, recentDamage: true, age: 8,
    }) === 'pullback', 'a hit in the last two ticks blocks re-engage');
    assert(engine.chooseIntent({
        intent: 'pullback', prev: 'pullback', age: 6, inDest: true, outOfRange: true, healed: false, healCoversFight: true,
    }) === 'pullback', '20% HP stays in pullback past the dwell');
    assert(engine.chooseIntent({
        intent: 'pullback', prev: 'pullback', age: 8, inDest: true, healStall: true, underHeal: false,
    }) === 'pullback', 'hits that do not rise while still out-damaged are not a stall');
    assert(engine.chooseIntent({
        intent: 'pullback', prev: 'pullback', age: 8, inDest: true, healStall: true, underHeal: true,
    }) === 'pullback', 'flat hits on a covered hold are not a home retreat');
    assert(engine.chooseIntent({
        intent: 'pullback', prev: 'pullback', age: 8, inDest: true, healed95: true, underHeal: true,
        recentDamage: false, healStall: true,
    }) === '', '95% and two quiet ticks re-engages even when hits are flat');
    const focus = engine.pullbackPark([
        {name: 'A0', x: 20, y: 20, heal: 600},
        {name: 'A1', x: 21, y: 20, heal: 600},
        {name: 'A2', x: 20, y: 21, heal: 600},
        {name: 'A3', x: 21, y: 21, heal: 600},
    ], engine.openCost(null), [{x: 25, y: 10}, {x: 26, y: 10}, {x: 24, y: 10}], [], {mustStep: 1});
    assert(focus && !focus.hold && focus.dmg > focus.heal,
        'per-creep incoming is compared with deliverable heal, ' + JSON.stringify(focus));
    assert(focus.creeps && focus.creeps.indexOf('/') > 0, 'the park names each creep incoming/heal');
    assert(engine.chooseIntent({
        intent: 'pullback', prev: 'pullback', age: 1, inDest: true, noSafe: true,
    }) === 'retreat', 'no tile under heal is retreat-home');
    const closeHeal = engine.squadHealAction(
        {name: 'H', x: 10, y: 10, room: 'W0N2'},
        [{name: 'A', x: 10, y: 11, room: 'W0N2', hits: 200, hitsMax: 1000},
            {name: 'B', x: 12, y: 10, room: 'W0N2', hits: 1000, hitsMax: 1000}]
    );
    assert(closeHeal && closeHeal.name === 'A' && !closeHeal.ranged,
        'a damaged neighbor is a close heal, got ' + JSON.stringify(closeHeal));
    const farHeal = engine.squadHealAction(
        {name: 'H', x: 10, y: 10, room: 'W0N2'},
        [{name: 'A', x: 10, y: 12, room: 'W0N2', hits: 200, hitsMax: 1000}]
    );
    assert(farHeal && farHeal.ranged, 'a damaged ally at range 2 is rangedHeal, got ' + JSON.stringify(farHeal));
    assert(!engine.squadHealAction(
        {name: 'H', x: 10, y: 10, room: 'W0N2'},
        [{name: 'A', x: 11, y: 10, room: 'W0N2', hits: 1000, hitsMax: 1000}]
    ), 'full HP has no heal target');
    assert(engine.squadHealOutput(
        {name: 'H', x: 10, y: 10, room: 'W0N2', heal: 12},
        [{name: 'A', x: 12, y: 10, room: 'W0N2', hits: 200, hitsMax: 1000}]
    ) > 0, 'heal output is positive when a damaged ally is in range 3');
    // Siege body: TOUGH, weapons, MOVE, HEAL last. At 31% the live suffix is still HEAL.
    (function () {
        const tough = 8;
        const ranged = 16;
        const heal = 16;
        const move = Math.ceil((tough + ranged + heal) / 4);
        const body = [];
        for (let i = 0; i < tough; i++) body.push('tough');
        for (let i = 0; i < ranged; i++) body.push('ranged_attack');
        for (let i = 0; i < move; i++) body.push('move');
        for (let i = 0; i < heal; i++) body.push('heal');
        const shaped = body.slice(0, 50);
        assert(shaped[0] === 'tough' && shaped[shaped.length - 1] === 'heal',
            'squad body is TOUGH first and HEAL last');
        const hits = [];
        let left = Math.round(shaped.length * 100 * 0.31);
        for (let i = shaped.length - 1; i >= 0; i--) {
            const h = Math.min(100, Math.max(0, left));
            hits[i] = h;
            left -= h;
        }
        let live = 0;
        for (let i = shaped.length - 1; i >= 0; i--) {
            if (!(hits[i] > 0)) break;
            if (shaped[i] === 'heal') live++;
        }
        assert(live > 0, '31% HP still has live HEAL parts, got ' + live);
    })();
    const edgeStay = engine.plan({
        members: [
            {name: 'A0', x: 24, y: 47, room: 'W0N2', leader: true},
            {name: 'A1', x: 25, y: 47, room: 'W0N2'},
            {name: 'A2', x: 24, y: 48, room: 'W0N2'},
            {name: 'A3', x: 25, y: 48, room: 'W0N2'},
        ],
        time: 7,
        sq: {phase: 'engage', since: 1, shape: 'pack', why: 'in-dest', cross: {dir: 5, along: 24, from: 'W0N2', to: 'W0N1'}},
        committed: true,
        dest: 'W0N2', goalRoom: 'W0N2',
        goal: {x: 26, y: 11, range: 3},
        costAt: engine.openCost(null), facing: 0,
    });
    const edgeDir = edgeStay.intents.A0 && edgeStay.intents.A0.dir;
    assert(edgeStay.phase !== 'exit-cross' && edgeDir !== 5,
        'a squad already in its goal room does not cross out, phase ' + edgeStay.phase + ' dir ' + edgeDir);
    assert(engine.chooseIntent({intent: 'pullback', inDest: true, fallingOut: true, healed: false, underHeal: false, age: 8}) === 'pullback',
        'HP falling while still out-damaged keeps stepping away');
    assert(engine.chooseIntent({intent: 'pullback', inDest: true, doorRetreat: true, outOfRange: true, healed95: true, underHeal: true, age: 6}) === '',
        'the home door does not steal a pullback at 95%');
    assert(engine.chooseIntent({inDest: true, sustained: true, age: 5}) === 'pullback',
        'sustained tower damage while engaging pulls back');
    assert(engine.chooseIntent({intent: 'retreat', inDest: true, latch: true, kite: true, damageOverHeal: true}) === 'retreat',
        'a committed retreat is not replaced by pullback');
    assert(engine.choosePhase({inDest: true, damageOverHeal: true}) !== 'enter',
        'enter is not chosen once the squad is inside');
    assert(engine.choosePhase({inDest: false}) === 'enter',
        'enter is the approach, before the cross');
    assert(engine.choosePhase({
        prev: 'pullback', age: 2, inDest: true, intent: 'pullback', doorRetreat: true,
    }) === 'pullback', 'a pullback dwells before it can become a retreat');
    assert(engine.choosePhase({
        prev: 'engage', age: 2, inDest: true, damageOverHeal: true,
    }) === 'engage', 'engage dwells before a new pullback');
    assert(engine.choosePhase({
        prev: 'pullback', age: 1, inDest: true, intent: 'pullback', lethal: true,
    }) === 'retreat', 'predicted death skips the dwell');
    assert(engine.choosePhase({prev: 'enter', age: 1, inDest: true}) === 'engage',
        'enter is not kept once the squad is inside');
    assert(engine.choosePhase({prev: 'retreat', age: 1, inDest: false, remnant: true}) === 'retreat',
        'a remnant stays in retreat instead of re-entering');
    assert(engine.choosePhase({prev: 'retreat', age: 1, inDest: false}) === 'retreat',
        'retreat dwells before enter');
    assert(engine.chooseIntent({intent: 'pullback', pinned: true, recovered: false}) === 'pullback', 'outside tower focus stays a pullback');
    assert(engine.chooseIntent({intent: 'pullback', lethal: true, recovered: false}) === 'retreat', 'a park that is still killing them is a retreat');
    assert(engine.chooseIntent({intent: 'retreat', kite: true, latch: true}) === 'retreat', 'a retreat does not become a pullback');
    assert(engine.chooseIntent({siegeLeave: true, kite: true, intent: 'pullback'}) === 'retreat', 'an explicit leave is a retreat');
    assert(engine.chooseIntent({hurt: false}) === '', 'a healthy squad has no intent');
    assert(engine.intentDisagrees('pullback', 'exit-cross', 'align', 0), 'pullback plus an exit cross disagrees');
    assert(engine.intentDisagrees('retreat', 'retreat', 'pullback', 0), 'retreat plus why pullback disagrees');
    assert(engine.intentDisagrees('retreat', 'retreat', 'latched', 1), 'retreat plus misc.pullback disagrees');
    assert(!engine.intentDisagrees('pullback', 'retreat', 'pullback', 0), 'pullback phase retreat agrees');

    const blockedCorner = engine.plan({
        members: [
            {name: 'A0', x: 20, y: 20, room: 'W0N1', leader: true},
            {name: 'A1', x: 21, y: 20, room: 'W0N1'},
            {name: 'A2', x: 20, y: 21, room: 'W0N1'},
            {name: 'A3', x: 21, y: 21, room: 'W0N1'},
        ],
        time: 8,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'square'},
        committed: true,
        dest: 'W0N2', goalRoom: 'W0N2',
        goal: {x: 20, y: 10, range: 0},
        costAt: function (x, y) { return x === 21 && y === 19 ? 255 : 1; },
        facing: 0,
    });
    const cornerDirs = ['A0', 'A1', 'A2', 'A3'].map(function (name) {
        return blockedCorner.intents[name] ? blockedCorner.intents[name].dir || 0 : 0;
    });
    const cornerSame = cornerDirs.every(function (dir) { return dir === cornerDirs[0]; });
    assert(cornerSame, 'a formed square shares one delta or holds, dirs ' + cornerDirs.join(','));
}

function testExitRoute() {
    const hop = engine.exitToward('W0N1', 'W0N2');
    assert(hop && hop.dir === 1 && hop.y === 0, 'W0N1 to W0N2 is the north exit, got ' + JSON.stringify(hop));
    const back = engine.exitToward('W0N2', 'W0N1');
    assert(back && back.dir === 5 && back.y === 49, 'the retreat exit is south, got ' + JSON.stringify(back));
    const west = engine.exitToward('W0N3', 'W1N3');
    assert(west && west.dir === 7, 'a west room is the west exit, got ' + JSON.stringify(west));
}

testFootprint();
testPlainsGap();
testChokeDowngrade();
testExitRollChain();
testExitArrivalInland();
testReformSkipsDoorWall();
testFormedDropsAnchor();
testArrivalHold();
testPocketDoesNotReverse();
testLongRouteFirstStep();
testFormSpotStays();
testExitCross();
testStragglerJoins();
testDoorDoesNotPark();
testPhaseLatch();
testRetreatLatch();
testSingleIntent();
testExitHoldForbidden();
testArrivalReform();
testRetreatRegroup();
testShallowSquareInland();
testRetreatDoor();
testLeaveEdgeNotInland();
testWideCrossSequence();
testDoorCross();
testBlockedTile();
testOffsetSquareSlides();
testSwampRoll();
testSwampSquareWaits();
testRollFatigueHold();
testPlainsDoor();
testGapKeepsFile();
testLateSwampHold();
testOpenPack();
testReformAfterGap();
testDefenseMoves();
testTowerSideSlip();
testPullbackKeepsGoing();
testUnformedRetreatDoor();
testInRoomPullback();
testBlockedTileReform();
testRetreatFileExit();
testFarBlockReroute();
testYieldTowardOwnSlot();
testExitRowSearchMatchesFilter();
testNearEdgeFormProgress();
testNarrowExitFiles();
testDiagonalWideDoor();
testPermutedSquare();
testEngageAfterCross();
// Live engine path. These layouts are what the dojo ran; plan() alone hid them.
function testRunLayouts() {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    function boot(terrainFn) {
        engine.resetHeap();
        global.OK = 0;
        global.TERRAIN_MASK_WALL = 1;
        global.TERRAIN_MASK_SWAMP = 2;
        global.FIND_CREEPS = 2;
        global.FIND_STRUCTURES = 1;
        global.Memory = {};
        global.Game = {
            time: 1,
            rooms: {},
            map: {getRoomTerrain: function () {
                return {get: function (x, y) { return terrainFn(x, y) || 0; }};
            }},
            getObjectById: function (id) { return global.Game._objs ? global.Game._objs[id] : null; },
        };
    }
    function make(spec) {
        return {
            id: spec.name,
            name: spec.name,
            hits: spec.hits == null ? 1000 : spec.hits,
            hitsMax: spec.hitsMax == null ? 1000 : spec.hitsMax,
            fatigue: 0,
            body: spec.body || [
                {type: 'move', hits: 100}, {type: 'move', hits: 100}, {type: 'move', hits: 100}, {type: 'move', hits: 100},
                {type: 'ranged_attack', hits: 100}, {type: 'heal', hits: 100}, {type: 'tough', hits: 100},
            ],
            spawning: false,
            memory: {
                leader: !!spec.leader,
                destination: spec.dest,
                retreating: spec.retreating,
                colony: spec.colony,
                sq: {},
                misc: spec.misc || {},
            },
            pos: {x: spec.x, y: spec.y, roomName: spec.room},
            move: function (dir) { this._dir = dir; this._src = this._quadPath; return 0; },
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
        if (x < 0 || y < 0 || x > 49 || y > 49) return;
        c.pos.x = x;
        c.pos.y = y;
    }
    function runTick(role, creeps) {
        for (let i = 0; i < creeps.length; i++) {
            creeps[i]._movedThisTick = 0;
            creeps[i]._dir = 0;
            creeps[i]._src = '';
            creeps[i].room = {name: creeps[i].pos.roomName, find: function () { return []; }};
        }
        engine.run(role);
        for (let i = 0; i < creeps.length; i++) apply(creeps[i]);
        Game.time++;
    }

    boot(function () { return 0; });
    const defend = [
        make({name: 'D0', x: 20, y: 25, room: 'W0N2', leader: true, dest: 'W0N2'}),
        make({name: 'D1', x: 21, y: 25, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'D2', x: 20, y: 26, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'D3', x: 21, y: 26, room: 'W0N2', dest: 'W0N2'}),
    ];
    defend[3].body = [{type: 'move', hits: 100}, {type: 'tough', hits: 100}, {type: 'tough', hits: 100}, {type: 'tough', hits: 100}];
    defend[0].hits = 400;
    defend[0].memory.target = 'fire-face';
    global.Game._objs = { 'fire-face': { id: 'fire-face', pos: { x: 25, y: 10, roomName: 'W0N2' } } };
    const defendRole = {
        creep: defend[0],
        squadForWave: function () { return defend; },
        isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 8, y: 25}}]; },
        adjustedThreats: function () { return []; },
    };
    let defenseMove = false;
    for (let t = 0; t < 3; t++) {
        runTick(defendRole, defend);
        for (let i = 0; i < defend.length; i++) {
            if (defend[i]._src === 'slip' || defend[i]._src === 'rotate') defenseMove = true;
        }
    }
    assert(defenseMove, 'run() issues a slip or rotate while engaging under visible towers, why ' + (defend[0].memory.sq && defend[0].memory.sq.defenseWhy));
    assert(defend.every(function (c) { return c.pos.roomName === 'W0N2'; }), 'a side-slip stays in the room');

    boot(function () { return 0; });
    const home = [
        make({name: 'P0', x: 24, y: 46, room: 'W0N2', leader: true, dest: 'W0N2', retreating: true, colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'P1', x: 25, y: 46, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'P2', x: 24, y: 47, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'P3', x: 25, y: 47, room: 'W0N2', dest: 'W0N2'}),
    ];
    const homeRole = {
        creep: home[0],
        squadForWave: function () { return home; },
        isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 25, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    let entered = false;
    let homeHeld = 0;
    for (let t = 0; t < 12; t++) {
        let dirs = 0;
        runTick(homeRole, home);
        for (let i = 0; i < home.length; i++) if (home[i]._dir) dirs++;
        if (!dirs && home[0].pos.roomName === 'W0N2') homeHeld++;
        if (home.every(function (c) { return c.pos.roomName === 'W0N1'; })) entered = true;
    }
    assert(entered, 'a formed retreat enters the staging room, ' + home.map(function (c) { return c.pos.roomName + ':' + c.pos.y; }).join(' '));
    assert(homeHeld < 5, 'an already-safe square does not hold in the target room, held ' + homeHeld);

    boot(function (x, y) {
        if ((y === 49 || y === 0) && (x < 24 || x > 26)) return 1;
        return 0;
    });
    const loose = [
        make({name: 'U0', x: 23, y: 40, room: 'W0N2', leader: true, dest: 'W0N2', retreating: true, colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'U1', x: 30, y: 36, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'U2', x: 22, y: 44, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'U3', x: 27, y: 33, room: 'W0N2', dest: 'W0N2'}),
    ];
    const looseRole = {creep: loose[0], squadForWave: function () { return loose; }, isSquadCommitted: function () { return true; }};
    let looseIn = false;
    for (let t = 0; t < 40 && !looseIn; t++) {
        runTick(looseRole, loose);
        looseIn = loose.every(function (c) { return c.pos.roomName === 'W0N1'; });
    }
    assert(looseIn, 'an unformed retreat packs and enters staging, ' + loose.map(function (c) {
        return c.pos.roomName + ':' + c.pos.x + ',' + c.pos.y;
    }).join(' '));

    assert(shape.allInRoom([
        {pos: {roomName: 'W0N2'}}, {pos: {roomName: 'W0N2'}},
    ], 'W0N2'), 'four bodies in the destination have landed');
    assert(!shape.allInRoom([
        {pos: {roomName: 'W0N2'}}, {pos: {roomName: 'W0N1'}},
    ], 'W0N2'), 'a body still in the origin has not landed');

    boot(function () { return 0; });
    const loosePack = [
        make({name: 'A0', x: 20, y: 5, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'A1', x: 21, y: 5, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'A2', x: 22, y: 6, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'A3', x: 21, y: 7, room: 'W0N1', dest: 'W0N2'}),
    ];
    const packRole = {creep: loosePack[0], squadForWave: function () { return loosePack; }, isSquadCommitted: function () { return true; }};
    let packed = false;
    let packHeld = 0;
    let reversed = false;
    const snaps = [];
    for (let t = 0; t < 8 && !packed; t++) {
        let dirs = 0;
        runTick(packRole, loosePack);
        for (let i = 0; i < loosePack.length; i++) if (loosePack[i]._dir) dirs++;
        const snap = loosePack.map(function (c) { return c.pos.x + ',' + c.pos.y; });
        if (snaps.length >= 1) {
            const prev = snaps[snaps.length - 1];
            const back = snaps.length >= 2 ? snaps[snaps.length - 2] : null;
            let flipped = 0;
            let held = 0;
            for (let i = 0; i < snap.length; i++) {
                if (back && snap[i] === back[i] && snap[i] !== prev[i]) flipped++;
                if (snap[i] === prev[i]) held++;
            }
            if (flipped && held >= 3) reversed = true;
        }
        snaps.push(snap);
        if (!dirs) packHeld++;
        packed = engine.isSquare(loosePack.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }));
    }
    assert(!reversed, 'assembly does not reverse a straggler');
    assert(packHeld === 0, 'an unformed squad does not sit on hold, held ' + packHeld);
    assert(packed, 'an unformed squad packs into a 2x2, ' + loosePack.map(function (c) {
        return c.pos.x + ',' + c.pos.y;
    }).join(' '));

    const loosePack10 = [
        make({name: 'B0', x: 25, y: 5, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'B1', x: 26, y: 5, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'B2', x: 25, y: 6, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'B3', x: 27, y: 7, room: 'W0N1', dest: 'W0N2'}),
    ];
    const packRole10 = {creep: loosePack10[0], squadForWave: function () { return loosePack10; }, isSquadCommitted: function () { return true; }};
    let packed10 = false;
    for (let t = 0; t < 8 && !packed10; t++) {
        runTick(packRole10, loosePack10);
        packed10 = engine.isSquare(loosePack10.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }));
    }
    assert(packed10, 'reform seed 10 packs into a 2x2, ' + loosePack10.map(function (c) {
        return c.pos.x + ',' + c.pos.y;
    }).join(' '));

    boot(function (x, y) {
        if (y === 49 && (x < 23 || x > 25)) return 1;
        return 0;
    });
    Game._objs = {tower: {id: 'tower', pos: {x: 24, y: 20, roomName: 'W0N2'}}};
    const retreatLoose = [
        make({name: 'R0', x: 22, y: 44, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'R1', x: 23, y: 44, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'R2', x: 22, y: 45, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'R3', x: 24, y: 46, room: 'W0N2', dest: 'W0N2'}),
    ];
    retreatLoose[0].memory.target = 'tower';
    const retreatLooseRole = {creep: retreatLoose[0], squadForWave: function () { return retreatLoose; }, isSquadCommitted: function () { return true; }};
    let retreatSquare = false;
    let engagedLoose = false;
    for (let t = 0; t < 8 && !retreatSquare; t++) {
        runTick(retreatLooseRole, retreatLoose);
        const phase = retreatLoose[0].memory.sq && retreatLoose[0].memory.sq.phase;
        retreatSquare = engine.isSquare(retreatLoose.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }));
        if (!retreatSquare && phase === 'engage') engagedLoose = true;
    }
    assert(!engagedLoose, 'engage waits until the squad is a 2x2');
    assert(retreatSquare, 'an unformed squad assembles before engage, ' + retreatLoose.map(function (c) {
        return c.pos.roomName + ':' + c.pos.x + ',' + c.pos.y;
    }).join(' '));

    function bodiesOf(creeps) {
        return creeps.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        });
    }
    function runUntilSquare(label, terrain, specs, check) {
        boot(terrain);
        const creeps = specs.map(function (s) { return make(s); });
        const role = {creep: creeps[0], squadForWave: function () { return creeps; }, isSquadCommitted: function () { return true; }};
        let square = false;
        let froze = false;
        for (let t = 0; t < 8 && !square; t++) {
            runTick(role, creeps);
            square = engine.isSquare(bodiesOf(creeps));
            const tired = creeps.some(function (c) { return c.fatigue > 0; });
            const held = creeps.every(function (c) { return !c._dir; });
            if (!square && held && !tired) froze = true;
            if (check) check(creeps, square);
        }
        assert(!froze, label + ' does not hold every body while unformed');
        assert(square, label + ' assembles into a 2x2, ' + creeps.map(function (c) {
            return c.pos.x + ',' + c.pos.y;
        }).join(' '));
    }
    function quad(room, dest, spots) {
        return spots.map(function (s, i) {
            return {name: 'Q' + i, x: s[0], y: s[1], room: room, leader: i === 0, dest: dest};
        });
    }
    function exitWall(lo, hi, swamp) {
        return function (x, y) {
            if (y === 0 && (x < lo || x > hi)) return 1;
            if (swamp && swamp(x, y)) return 2;
            return 0;
        };
    }
    runUntilSquare('reform s9', exitWall(21, 24, function (x, y) { return x >= 23 && x <= 25 && (y === 1 || y === 2); }),
        quad('W0N1', 'W0N2', [[20, 5], [21, 5], [22, 6], [21, 7]]));
    runUntilSquare('reform s10', exitWall(24, 27),
        quad('W0N1', 'W0N2', [[25, 5], [26, 5], [25, 6], [27, 7]]));
    runUntilSquare('reform s11', exitWall(20, 21, function (x, y) { return x >= 21 && x <= 23 && (y === 1 || y === 2); }),
        quad('W0N1', 'W0N2', [[20, 5], [21, 5], [20, 6], [22, 7]]));
    runUntilSquare('reform s20', exitWall(22, 24, function (x, y) { return (x === 23 || x === 24) && (y === 1 || y === 2); }),
        quad('W0N1', 'W0N2', [[21, 5], [22, 5], [21, 6], [21, 7]]));
    runUntilSquare('door-cross s12', function (x, y) { return y === 0 || y === 49 ? 2 : 0; },
        quad('W0N1', 'W0N2', [[21, 5], [22, 5], [21, 6], [23, 7]]));
    runUntilSquare('door-cross s13', function (x, y) { return y === 0 || y === 49 ? 2 : 0; },
        quad('W0N1', 'W0N2', [[20, 6], [21, 6], [20, 7], [20, 8]]));
    runUntilSquare('choke-file s10', function (x, y) {
        if (y === 13 && x !== 24 && x !== 25) return 1;
        if (y === 0 && (x < 25 || x > 27)) return 1;
        return 0;
    }, quad('W0N1', 'W0N2', [[24, 18], [25, 18], [24, 19], [26, 20]]));
    runUntilSquare('reform s15', exitWall(25, 27, function (x, y) { return (x === 25 || x === 26) && (y === 1 || y === 2); }),
        quad('W0N1', 'W0N2', [[24, 3], [25, 3], [24, 4], [26, 5]]),
        function (creeps, square) {
            const phase = creeps[0].memory.sq && creeps[0].memory.sq.phase;
            if (!square) {
                assert(phase !== 'exit-cross', 'reform s15 does not align before it is a 2x2, phase ' + phase);
                creeps.forEach(function (c) {
                    assert(c.pos.y > 1, 'reform s15 stays off the door until it is a 2x2, y ' + c.pos.y);
                });
            }
        });

    boot(function (x, y) {
        if (y === 0 && (x < 20 || x > 22)) return 1;
        if ((x === 25 && y === 20) || (x === 28 && y === 24) || (x === 32 && y === 30) || (x === 17 && y === 20)) return 1;
        if ((x === 25 || x === 26) && (y === 24 || y === 25)) return 2;
        return 0;
    });
    const field = [
        make({name: 'F0', x: 21, y: 39, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'F1', x: 22, y: 39, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'F2', x: 21, y: 40, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'F3', x: 22, y: 40, room: 'W0N1', dest: 'W0N2'}),
    ];
    const fieldRole = {creep: field[0], squadForWave: function () { return field; }, isSquadCommitted: function () { return true; }};
    let fieldBroke = false;
    let fieldSplit = false;
    let fieldGoal = false;
    let fieldFroze = false;
    for (let t = 0; t < 40 && !fieldGoal; t++) {
        runTick(fieldRole, field);
        const square = engine.isSquare(field.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }));
        if (!square) fieldBroke = true;
        const dirs = field.map(function (c) { return c._dir || 0; });
        const used = {};
        for (let i = 0; i < dirs.length; i++) if (dirs[i]) used[dirs[i]] = 1;
        if (Object.keys(used).length > 1) fieldSplit = true;
        const tired = field.some(function (c) { return c.fatigue > 0; });
        if (!square && dirs.every(function (d) { return !d; }) && !tired) fieldFroze = true;
        if (field.every(function (c) { return c.pos.roomName === 'W0N1' && c.pos.y <= 14; })) fieldGoal = true;
    }
    assert(!fieldBroke, 'open field stays a 2x2, ' + field.map(function (c) { return c.pos.x + ',' + c.pos.y; }).join(' '));
    assert(!fieldSplit, 'open field uses one direction for the whole footprint');
    assert(!fieldFroze, 'open field does not hold every body while unformed');
    assert(fieldGoal, 'open field reaches the goal line as a 2x2');

    boot(function (x, y) { return x === 22 && y === 18 ? 1 : 0; });
    const wallSquad = [
        make({name: 'W0', x: 21, y: 20, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'W1', x: 22, y: 20, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'W2', x: 21, y: 21, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'W3', x: 22, y: 21, room: 'W0N1', dest: 'W0N2'}),
    ];
    const loneWallRole = {creep: wallSquad[0], squadForWave: function () { return wallSquad; }, isSquadCommitted: function () { return true; }};
    let aroundBroke = false;
    let aroundFiled = false;
    for (let t = 0; t < 6; t++) {
        runTick(loneWallRole, wallSquad);
        if (!engine.isSquare(wallSquad.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }))) aroundBroke = true;
        if (wallSquad[0].memory.sq && wallSquad[0].memory.sq.shape === 'file') aroundFiled = true;
    }
    assert(!aroundBroke, 'a lone wall is walked around as a 2x2');
    assert(!aroundFiled, 'a lone wall does not drop the squad into file');

    boot(function (x, y) { return (y === 0 || y === 49) && (x < 24 || x > 25) ? 1 : 0; });
    const pull = [
        make({name: 'B0', x: 24, y: 22, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1', intent: 'pullback'}}),
        make({name: 'B1', x: 25, y: 22, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'B2', x: 24, y: 23, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'B3', x: 25, y: 23, room: 'W0N2', dest: 'W0N2'}),
    ];
    const pullRole = {
        creep: pull[0], squadForWave: function () { return pull; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 24, y: 10}}, {pos: {x: 23, y: 10}}, {pos: {x: 25, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    let pullLeft = false;
    for (let t = 0; t < 20; t++) {
        runTick(pullRole, pull);
        if (pull.some(function (c) { return c.pos.roomName !== 'W0N2' || c.pos.y <= 0 || c.pos.y >= 49; })) pullLeft = true;
    }
    const pullSquare = engine.isSquare(pull.map(function (c) {
        return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
    }));
    const pullClear = pull.every(function (c) { return c.pos.y - 10 >= 20; });
    assert(!pullLeft, 'an in-room pullback does not take the exit, ' + pull.map(function (c) {
        return c.pos.roomName + ':' + c.pos.y;
    }).join(' '));
    assert(pullSquare && pullClear,
        'an in-room pullback keeps walking away from the towers as a 2x2, ' + pull.map(function (c) { return c.pos.x + ',' + c.pos.y; }).join(' '));

    boot(function () { return 0; });
    const hurtRetreat = [
        make({name: 'T0', x: 24, y: 22, room: 'W0N2', leader: true, dest: 'W0N2', retreating: true, colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'T1', x: 25, y: 22, room: 'W0N2', dest: 'W0N2', retreating: true}),
        make({name: 'T2', x: 24, y: 23, room: 'W0N2', dest: 'W0N2', retreating: true}),
        make({name: 'T3', x: 25, y: 23, room: 'W0N2', dest: 'W0N2', retreating: true}),
    ];
    const hurtRole = {
        creep: hurtRetreat[0], squadForWave: function () { return hurtRetreat; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 24, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    let hurtLeft = false;
    for (let t = 0; t < 30 && !hurtLeft; t++) {
        runTick(hurtRole, hurtRetreat);
        hurtLeft = hurtRetreat.every(function (c) { return c.pos.roomName === 'W0N1'; });
    }
    assert(hurtLeft, 'a retreat order leaves for staging even inside tower range, ' + hurtRetreat.map(function (c) {
        return c.pos.roomName + ':' + c.pos.y;
    }).join(' '));

    boot(function (x, y) { return (y === 0 || y === 49) && (x < 24 || x > 25) ? 1 : 0; });
    const stuckPull = [
        make({name: 'K0', x: 24, y: 22, room: 'W0N2', leader: true, dest: 'W0N2', retreating: true, colony: 'W0N1', misc: {stagingRoom: 'W0N1', intent: 'pullback', pullback: 1}}),
        make({name: 'K1', x: 25, y: 22, room: 'W0N2', dest: 'W0N2', retreating: true}),
        make({name: 'K2', x: 24, y: 23, room: 'W0N2', dest: 'W0N2', retreating: true}),
        make({name: 'K3', x: 25, y: 23, room: 'W0N2', dest: 'W0N2', retreating: true}),
    ];
    const stuckRole = {
        creep: stuckPull[0], squadForWave: function () { return stuckPull; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 24, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    let stuckLeft = false;
    for (let t = 0; t < 16; t++) {
        runTick(stuckRole, stuckPull);
        if (stuckPull.some(function (c) { return c.pos.roomName !== 'W0N2' || c.pos.y <= 0 || c.pos.y >= 49; })) stuckLeft = true;
    }
    assert(!stuckLeft && stuckPull[0].memory.sq.phase !== 'exit-cross',
        'pullback intent ignores a retreat flag and does not exit, phase ' + stuckPull[0].memory.sq.phase);

    boot(function () { return 0; });
    const flagged = [
        make({name: 'G0', x: 24, y: 46, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1', intent: 'retreat', pullback: 1}}),
        make({name: 'G1', x: 25, y: 46, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'G2', x: 24, y: 47, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'G3', x: 25, y: 47, room: 'W0N2', dest: 'W0N2'}),
    ];
    const flaggedRole = {creep: flagged[0], squadForWave: function () { return flagged; }, isSquadCommitted: function () { return true; }};
    let flaggedHome = false;
    for (let t = 0; t < 12 && !flaggedHome; t++) {
        runTick(flaggedRole, flagged);
        flaggedHome = flagged.every(function (c) { return c.pos.roomName === 'W0N1'; });
    }
    assert(flaggedHome && flagged[0].memory.sq.why !== 'pullback',
        'retreat intent leaves and does not park, why ' + (flagged[0].memory.sq && flagged[0].memory.sq.why));

    boot(function () { return 0; });
    const tired = [
        make({name: 'Q0', x: 25, y: 26, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'Q1', x: 26, y: 26, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'Q2', x: 25, y: 27, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'Q3', x: 26, y: 27, room: 'W0N1', dest: 'W0N2'}),
    ];
    tired[1].fatigue = 8;
    const tiredRole = {creep: tired[0], squadForWave: function () { return tired; }, isSquadCommitted: function () { return true; }};
    runTick(tiredRole, tired);
    assert(tired.every(function (c) { return !c._dir; }), 'a tired body holds the other three, dirs ' + tired.map(function (c) { return c._dir; }).join(','));

    boot(function (x, y) { return x >= 25 && x <= 26 && y >= 24 && y <= 25 ? 2 : 0; });
    const bog = [
        make({name: 'S0', x: 25, y: 24, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'S1', x: 26, y: 24, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'S2', x: 25, y: 25, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'S3', x: 26, y: 25, room: 'W0N1', dest: 'W0N2'}),
    ];
    bog[0].memory.sq.posKey = 'S0@W0N1:25,26|S1@W0N1:26,26|S2@W0N1:25,27|S3@W0N1:26,27';
    const bogRole = {creep: bog[0], squadForWave: function () { return bog; }, isSquadCommitted: function () { return true; }};
    runTick(bogRole, bog);
    assert(bog.every(function (c) { return !c._dir; }), 'a square that just reached swamp waits together, dirs ' + bog.map(function (c) { return c._dir; }).join(','));

    boot(function (x, y) { return y === 15 && x !== 25 ? 1 : 0; });
    const choke = [
        make({name: 'C0', x: 24, y: 20, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'C1', x: 25, y: 20, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'C2', x: 24, y: 21, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'C3', x: 25, y: 21, room: 'W0N1', dest: 'W0N2'}),
    ];
    const chokeRole = {creep: choke[0], squadForWave: function () { return choke; }, isSquadCommitted: function () { return true; }};
    let through = false;
    let reformed = false;
    let brokeEarly = false;
    let lastGap = -1;
    let reformedAt = -1;
    let maxSpread = 0;
    for (let t = 0; t < 28; t++) {
        const before = choke.map(function (c) { return {x: c.pos.x, y: c.pos.y, room: c.pos.roomName, name: c.name}; });
        const wasSquare = engine.isSquare(before);
        const ys = before.map(function (c) { return c.y; }).sort(function (a, b) { return a - b; });
        let spread = 0;
        for (let i = 1; i < ys.length; i++) if (ys[i] - ys[i - 1] > spread) spread = ys[i] - ys[i - 1];
        const split = before.some(function (c) { return c.y < 15; }) && before.some(function (c) { return c.y >= 15; });
        if (split && spread > maxSpread) maxSpread = spread;
        if (before.some(function (c) { return c.y === 15; })) lastGap = t;
        for (let i = 0; i < choke.length; i++) {
            if (choke[i].fatigue > 0) choke[i].fatigue--;
            choke[i]._dir = 0;
        }
        runTick(chokeRole, choke);
        const chokeSquare = engine.isSquare(choke.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }));
        const chokeTired = choke.some(function (c) { return c.fatigue > 0; });
        const chokeHeld = choke.every(function (c) { return !c._dir; });
        assert(chokeSquare || !chokeHeld || chokeTired, 'the choke squad does not hold every body while unformed');
        for (let i = 0; i < choke.length; i++) {
            if (choke[i].pos.y === 15 && choke[i].pos.x === 25 && before[i].y !== 15) choke[i].fatigue = 3;
        }
        const minY = Math.min.apply(null, before.map(function (c) { return c.y; }));
        if (wasSquare && minY > 16 && !engine.isSquare(choke.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }))) brokeEarly = true;
        if (choke.every(function (c) { return c.pos.y < 15; })) through = true;
        const nowSquare = engine.isSquare(choke.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }));
        if (through && nowSquare) {
            reformed = true;
            if (reformedAt < 0) reformedAt = t;
        }
    }
    assert(!brokeEarly, 'the square stays a 2x2 until the gap is the next step');
    assert(maxSpread <= 2, 'the file stays within one tile of the body ahead, spread ' + maxSpread);
    assert(through, 'the squad files through the 1-wide gap, ' + choke.map(function (c) { return c.pos.x + ',' + c.pos.y; }).join(' '));
    assert(reformed, 'after the choke the squad assembles into a 2x2');
    assert(reformedAt >= 0 && lastGap >= 0 && reformedAt - lastGap <= 2,
        'the squad is a 2x2 within 2 ticks of clearing the choke, gap ' + lastGap + ' square ' + reformedAt);

    boot(function (x, y) {
        if (y === 0 && (x < 24 || x > 25)) return 1;
        if (x === 25 && (y === 1 || y === 2)) return 2;
        return 0;
    });
    const heavy = [];
    for (let i = 0; i < 10; i++) heavy.push({type: 'move', hits: 100});
    for (let i = 0; i < 30; i++) heavy.push({type: 'tough', hits: 100});
    const swamp = [
        make({name: 'S0', x: 24, y: 1, room: 'W0N1', leader: true, dest: 'W0N2', body: heavy}),
        make({name: 'S1', x: 25, y: 1, room: 'W0N1', dest: 'W0N2', body: heavy}),
        make({name: 'S2', x: 24, y: 2, room: 'W0N1', dest: 'W0N2', body: heavy}),
        make({name: 'S3', x: 25, y: 2, room: 'W0N1', dest: 'W0N2', body: heavy}),
    ];
    const swampRole = {creep: swamp[0], squadForWave: function () { return swamp; }, isSquadCommitted: function () { return true; }};
    runTick(swampRole, swamp);
    for (let i = 0; i < swamp.length; i++) swamp[i].fatigue = 0;
    for (let i = 0; i < swamp.length; i++) swamp[i]._dir = 0;
    engine.resetHeap();
    // Keep terrain. resetHeap drops the plan cache only; tiles were cleared too.
    global.Game.time = 2;
    runTick(swampRole, swamp);
    const near = swamp.filter(function (c) { return c.pos.roomName === 'W0N1'; });
    assert(near.every(function (c) { return !c._dir; }),
        'the near side waits before swamp fatigue is visible, dirs ' + swamp.map(function (c) { return (c._dir || 0) + '@' + c.pos.roomName; }).join(','));

    boot(function (x, y) { return x === 25 && y === 25 ? 1 : 0; });
    const around = [
        make({name: 'W0', x: 24, y: 30, room: 'W0N1', leader: true, dest: 'W0N2'}),
        make({name: 'W1', x: 25, y: 30, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'W2', x: 24, y: 31, room: 'W0N1', dest: 'W0N2'}),
        make({name: 'W3', x: 25, y: 31, room: 'W0N1', dest: 'W0N2'}),
    ];
    const wallRole = {creep: around[0], squadForWave: function () { return around; }, isSquadCommitted: function () { return true; }};
    let filed = false;
    for (let t = 0; t < 12; t++) {
        runTick(wallRole, around);
        if (around[0].memory.sq && around[0].memory.sq.shape === 'file') filed = true;
    }
    assert(!filed, 'an isolated wall is walked around as a pack');
    assert(around.every(function (c) { return c.pos.y < 25; }), 'the square gets past the wall, y ' + around[0].pos.y);

    boot(function (x, y) {
        if ((y === 49 || y === 0) && (x < 24 || x > 26)) return 1;
        return 0;
    });
    const backers = [
        make({name: 'R0', x: 23, y: 46, room: 'W0N2', leader: true, dest: 'W0N2', retreating: true, colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'R1', x: 30, y: 44, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'R2', x: 22, y: 48, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'R3', x: 27, y: 42, room: 'W0N2', dest: 'W0N2'}),
    ];
    const retreatRole = {creep: backers[0], squadForWave: function () { return backers; }, isSquadCommitted: function () { return true; }};
    let returned = false;
    let squared = false;
    for (let t = 0; t < 30 && !squared; t++) {
        const was = backers.map(function (c) { return c.pos.roomName; });
        runTick(retreatRole, backers);
        for (let i = 0; i < backers.length; i++) {
            if (was[i] === 'W0N1' && backers[i].pos.roomName === 'W0N2') returned = true;
        }
        if (backers.every(function (c) { return c.pos.roomName === 'W0N1'; }) && engine.isSquare(backers.map(function (c) {
            return {name: c.name, x: c.pos.x, y: c.pos.y, room: c.pos.roomName};
        }))) squared = true;
    }
    assert(squared && !returned, 'an unformed retreat lands all four and squares without bouncing, ' + backers.map(function (c) {
        return c.pos.roomName + ':' + c.pos.x + ',' + c.pos.y;
    }).join(' '));

    boot(function (x, y) {
        if (y === 49 && (x < 24 || x > 26)) return 1;
        if (x >= 28 && x <= 30 && (y === 47 || y === 48)) return 1;
        return 0;
    });
    const seed4 = [
        make({name: 'A0', x: 24, y: 44, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'A1', x: 25, y: 44, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'A2', x: 24, y: 45, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'A3', x: 26, y: 46, room: 'W0N2', dest: 'W0N2'}),
    ];
    const seed4Role = {
        creep: seed4[0], squadForWave: function () { return seed4; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 25, y: 20}}, {pos: {x: 26, y: 20}}, {pos: {x: 24, y: 20}}]; },
        adjustedThreats: function () { return []; },
    };
    let eastSlip = 0;
    let inland = 0;
    let retreated = false;
    for (let t = 0; t < 10; t++) {
        runTick(seed4Role, seed4);
        const phase = seed4[0].memory.sq && seed4[0].memory.sq.phase;
        if (phase === 'retreat' || phase === 'exit-cross' || seed4[0].memory.retreating) retreated = true;
        const dir = seed4[0]._dir || 0;
        if (dir === 3) eastSlip++;
        if (dir === 1 || dir === 2 || dir === 8) inland++;
    }
    const seed4Home = seed4.every(function (c) { return c.pos.roomName === 'W0N1'; });
    assert(!retreated && !seed4Home && inland > 0 && eastSlip <= 1,
        'seed 4 steps inland beside the door instead of leaving or slipping east, east ' + eastSlip + ' inland ' + inland + ' ' + seed4.map(function (c) {
            return c.pos.roomName + ':' + c.pos.x + ',' + c.pos.y;
        }).join(' '));

    boot(function () { return 0; });
    const backIn = [
        make({name: 'H0', x: 24, y: 40, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1', reengageUntil: 20}}),
        make({name: 'H1', x: 25, y: 40, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'H2', x: 24, y: 41, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'H3', x: 25, y: 41, room: 'W0N2', dest: 'W0N2'}),
    ];
    global.Game.time = 10;
    const backRole = {
        creep: backIn[0], squadForWave: function () { return backIn; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 24, y: 10}}, {pos: {x: 25, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    runTick(backRole, backIn);
    const backDir = backIn[0]._dir || 0;
    assert(backDir === 1 || backDir === 2 || backDir === 8,
        'a healed pullback steps back toward the towers, dir ' + backDir);

    boot(function () { return 0; });
    const parked = [
        make({name: 'Z0', x: 10, y: 46, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1', intent: 'pullback'}}),
        make({name: 'Z1', x: 11, y: 46, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'Z2', x: 10, y: 47, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'Z3', x: 11, y: 47, room: 'W0N2', dest: 'W0N2'}),
    ];
    const parkRole = {
        creep: parked[0], squadForWave: function () { return parked; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 24, y: 10}}, {pos: {x: 25, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    let toward = 0;
    let leftRoom = false;
    for (let t = 0; t < 10; t++) {
        runTick(parkRole, parked);
        const dir = parked[0]._dir || 0;
        if (dir === 1 || dir === 2 || dir === 8) toward++;
        if (parked.some(function (c) { return c.pos.roomName !== 'W0N2'; })) leftRoom = true;
    }
    assert(!leftRoom && toward === 0,
        'a pullback on the south edge does not walk back into the towers or leave, toward ' + toward + ' ' + parked.map(function (c) {
            return c.pos.roomName + ':' + c.pos.y;
        }).join(' '));

    // Retreat-path seed 8 with no hit loss: already inside, on the south exit
    // row. A wall slip steps inland. It does not leave, and enter is not the phase.
    boot(function (x, y) {
        if (y === 49 && (x < 24 || x > 26)) return 1;
        return 0;
    });
    const edge8 = [
        make({name: 'E0', x: 29, y: 47, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1'}}),
        make({name: 'E1', x: 30, y: 47, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'E2', x: 29, y: 48, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'E3', x: 30, y: 48, room: 'W0N2', dest: 'W0N2'}),
    ];
    const edgeRole = {
        creep: edge8[0], squadForWave: function () { return edge8; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 25, y: 20}}, {pos: {x: 26, y: 20}}, {pos: {x: 24, y: 20}}]; },
        adjustedThreats: function () { return []; },
    };
    let westOnly = 0;
    let towardDoor = 0;
    for (let t = 0; t < 12; t++) {
        runTick(edgeRole, edge8);
        const phase = edge8[0].memory.sq && edge8[0].memory.sq.phase;
        assert(phase !== 'enter', 'enter is not re-selected inside the room, phase ' + phase);
        const dir = edge8[0]._dir || 0;
        if (dir === 7) westOnly++;
        if (dir === 4 || dir === 5 || dir === 6 || dir === 7) towardDoor++;
    }
    const steppedIn = edge8.every(function (c) { return c.pos.roomName === 'W0N2' && c.pos.y < 47; });
    assert(!edge8[0].memory.retreating && steppedIn
        && !(edge8[0].memory.sq && edge8[0].memory.sq.phase === 'retreat'),
        'retreat-path seed 8 steps inland off the south edge instead of leaving, ' + edge8.map(function (c) {
            return c.pos.roomName + ':' + c.pos.x + ',' + c.pos.y;
        }).join(' '));
    assert(westOnly < 12, 'retreat-path seed 8 does not only slide west, west ' + westOnly + ' door ' + towardDoor);

    // A finished pullback on the south edge re-engages. It does not leave.
    boot(function (x, y) {
        if (y === 49 && (x < 24 || x > 26)) return 1;
        return 0;
    });
    const healedBack = [
        make({name: 'H0', x: 22, y: 46, room: 'W0N2', leader: true, dest: 'W0N2', colony: 'W0N1', misc: {stagingRoom: 'W0N1', intent: 'pullback', pullCycle: 1, reengageUntil: 30}}),
        make({name: 'H1', x: 23, y: 46, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'H2', x: 22, y: 47, room: 'W0N2', dest: 'W0N2'}),
        make({name: 'H3', x: 23, y: 47, room: 'W0N2', dest: 'W0N2'}),
    ];
    global.Game.time = 10;
    const healRole = {
        creep: healedBack[0], squadForWave: function () { return healedBack; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 24, y: 10}}]; },
        adjustedThreats: function () { return []; },
    };
    // The order is already cleared the way shouldRetreat does after a heal.
    healedBack[0].memory.misc.intent = undefined;
    let steppedBack = false;
    for (let t = 0; t < 8; t++) {
        runTick(healRole, healedBack);
        const dir = healedBack[0]._dir || 0;
        if (dir === 1 || dir === 2 || dir === 8) steppedBack = true;
    }
    assert(!healedBack[0].memory.retreating && healedBack.every(function (c) { return c.pos.roomName === 'W0N2'; }),
        'a healed pullback stays in the room, ' + healedBack.map(function (c) {
            return c.pos.roomName + ':' + c.pos.x + ',' + c.pos.y;
        }).join(' '));
    assert(steppedBack, 'a healed pullback steps back toward the towers');

    // Healthy engage, no damage for 2 ticks: never increase range to the target.
    boot(function () { return 0; });
    const healthy = [
        make({name: 'N0', x: 24, y: 40, room: 'W0N2', leader: true, dest: 'W0N2', hits: 950, hitsMax: 1000}),
        make({name: 'N1', x: 25, y: 40, room: 'W0N2', hits: 950, hitsMax: 1000}),
        make({name: 'N2', x: 24, y: 41, room: 'W0N2', hits: 950, hitsMax: 1000}),
        make({name: 'N3', x: 25, y: 41, room: 'W0N2', hits: 950, hitsMax: 1000}),
    ];
    healthy[0].memory.target = 'north-tower';
    healthy[0].memory.misc.slipHits = 3800;
    healthy[0].memory.misc.slipHits2 = 3800;
    global.Game._objs = {'north-tower': {id: 'north-tower', pos: {x: 26, y: 11, roomName: 'W0N2'}}};
    const healthyRole = {
        creep: healthy[0], squadForWave: function () { return healthy; }, isSquadCommitted: function () { return true; },
        hostileTowersIn: function () { return [{pos: {x: 26, y: 11}}]; },
        adjustedThreats: function () { return []; },
        siegeCloseRange: function () { return 3; },
    };
    function meanRange(list) {
        let s = 0;
        for (let i = 0; i < list.length; i++) {
            const dx = Math.abs(list[i].pos.x - 26);
            const dy = Math.abs(list[i].pos.y - 11);
            s += dx > dy ? dx : dy;
        }
        return s / list.length;
    }
    let grew = false;
    for (let t = 0; t < 6; t++) {
        const before = meanRange(healthy);
        runTick(healthyRole, healthy);
        const after = meanRange(healthy);
        if (after > before + 0.01) grew = true;
    }
    assert(!grew, 'a healthy engage does not slip away from the target, ' + healthy.map(function (c) {
        return c.pos.x + ',' + c.pos.y + ':' + (c._dir || 0);
    }).join(' '));
}

testExitRoute();
testRunLayouts();
testColumnBeforeExit();
testSquareBeforeGap();
testExitFatigueWaits();
testCrossingLanes();
testFrontWaitsOneRank();
testHalfCrossFollows();
testRollingCrossSameTick();
testRollWithoutLatch();
testCatchUpReforms();
function testFormOriginFollowsJoiner() {
    // Seeds 2/10: the pin was the centroid of the first body out of the spawn. A fourth
    // body joining retakes it where the wave actually stands.
    const open = wallGrid([]);
    const bodies = [
        {name: 'a', x: 35, y: 28, room: 'W0N1', leader: true},
        {name: 'b', x: 36, y: 28, room: 'W0N1'},
        {name: 'c', x: 34, y: 29, room: 'W0N1'},
        {name: 'd', x: 38, y: 30, room: 'W0N1'},
    ];
    const joined = engine.plan({
        members: bodies, time: 20, committed: false, dest: 'W0N4', goalRoom: 'W0N4', costAt: open, facing: 0,
        sq: {phase: 'forming', since: 1, formOrigin: {x: 30, y: 26}, formN: 3},
    });
    const o1 = joined.sq && joined.sq.formOrigin;
    assert(o1 && Math.abs(o1.x - 36) <= 1 && Math.abs(o1.y - 29) <= 1 && joined.sq.formN === 4, 'a joining body retakes the form origin, got ' + JSON.stringify(o1));
    const same = engine.plan({
        members: bodies, time: 21, committed: false, dest: 'W0N4', goalRoom: 'W0N4', costAt: open, facing: 0,
        sq: {phase: 'forming', since: 1, formOrigin: {x: 30, y: 26}, formN: 4},
    });
    const o2 = same.sq && same.sq.formOrigin;
    assert(o2 && o2.x === 30 && o2.y === 26, 'with no new body the origin is kept, got ' + JSON.stringify(o2));
}

// CPU work units: a 2x2 held for 30 ticks with no sidestep available. Every
// formedDirOk on this grid costs exactly one room.find, so the find count is the
// number of direction evaluations. Before the shared per-call memo this was 394 (the
// stall breaker re-ran every direction once the hold passed 8 ticks); with it each
// direction is evaluated once per tick, 240 for 30 ticks. The search still runs every
// tick, so a sidestep that opens is taken on the same tick as before.
function testLockFormedSquareCpu() {
    const prevGame = global.Game;
    const prevFind = global.FIND_CREEPS;
    global.FIND_CREEPS = 101;
    let finds = 0;
    const room = {name: 'W0N1', find: function () { finds++; return []; }};
    global.Game = {time: 1, rooms: {W0N1: room}};
    engine.resetHeap();
    const bodies = [
        {name: 'hq0', x: 20, y: 20, room: 'W0N1'},
        {name: 'hq1', x: 21, y: 20, room: 'W0N1'},
        {name: 'hq2', x: 20, y: 21, room: 'W0N1'},
        {name: 'hq3', x: 21, y: 21, room: 'W0N1'},
    ];
    const cost = function (x, y) {
        if (x >= 20 && x <= 21 && y >= 20 && y <= 21) return engine.PLAIN;
        return engine.BLOCKED;
    };
    const goal = {x: 20, y: 5, range: 0};
    let last = null;
    for (let t = 1; t <= 30; t++) {
        global.Game.time = t;
        const intents = {};
        for (let i = 0; i < bodies.length; i++) {
            intents[bodies[i].name] = {dir: 1, source: 'pack', action: 'square'};
        }
        engine.lockFormedSquare(intents, bodies, cost, false, goal);
        last = intents;
    }
    global.Game = prevGame;
    global.FIND_CREEPS = prevFind;
    assert(last && bodies.every(function (b) { return last[b.name].dir === 0; }),
        'a fully walled held square still holds, got ' + JSON.stringify(last));
    assert(finds > 0 && finds <= 8 * 30,
        'a held square evaluates each direction once per tick, find calls ' + finds);
    const text = require('fs').readFileSync(path.join(__dirname, '../default/modules/squadEngine.js'), 'utf8');
    const body = /function lockFormedSquare[\s\S]*?\n\}\n/.exec(text);
    assert(body && body[0].indexOf('.sort(') < 0, 'lockFormedSquare builds no sorted key per call');
}

testFormOriginFollowsJoiner();
testFormedLandingYield();
testR18FormingOneIntent();
testLockFormedSquareCpu();

// A2 is tired on the landing column. A0 waits at y=48 instead of stepping
// onto the exit. Once A0 is on y=0, both it and the body on y=1 roll inland.
function testColumnBeforeExit() {
    const blocked = [
        {name: 'A0', x: 24, y: 48, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 48, room: 'W0N2'},
        {name: 'A2', x: 24, y: 1, room: 'W0N1', fatigue: 4},
        {name: 'A3', x: 25, y: 2, room: 'W0N1'},
    ];
    const held = engine.plan({
        members: blocked,
        time: 27,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'retreat-exit',
            cross: {dir: 5, along: 24, from: 'W0N2', to: 'W0N1'},
        },
        committed: true,
        retreating: true,
        latch: true,
        intent: 'retreat',
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(held.intents.A0.dir === 5,
        'a fresh leader follows onto the exit after a squadmate has crossed, got ' + JSON.stringify(held.intents.A0));
    const arrived = [
        {name: 'A0', x: 24, y: 0, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 48, room: 'W0N2'},
        {name: 'A2', x: 24, y: 1, room: 'W0N1'},
        {name: 'A3', x: 25, y: 2, room: 'W0N1'},
    ];
    const inland = engine.plan({
        members: arrived,
        time: 28,
        sq: held.sq,
        committed: true,
        retreating: true,
        latch: true,
        intent: 'retreat',
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(inland.intents.A0.dir === 5 && inland.intents.A0.reason === 'roll-in',
        'the leader on y=0 rolls inland, got ' + JSON.stringify(inland.intents.A0));
    assert(inland.intents.A2.dir === 5 && inland.intents.A2.reason === 'roll-in',
        'the body on y=1 leaves the landing the same tick, got ' + JSON.stringify(inland.intents.A2));
    const parked = [
        {name: 'A0', x: 24, y: 2, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 0, room: 'W0N1'},
        {name: 'A2', x: 24, y: 3, room: 'W0N1'},
        {name: 'A3', x: 25, y: 2, room: 'W0N1'},
    ];
    const edge = engine.plan({
        members: parked,
        time: 30,
        sq: {phase: 'regroup', since: 20, shape: 'pack', why: 'inland'},
        committed: true,
        retreating: true,
        latch: true,
        intent: 'retreat',
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(edge.intents.A1.dir === 5 && edge.intents.A1.reason === 'roll-in',
        'a body on y=0 still rolls after the cross latch is gone, got ' + JSON.stringify(edge.intents.A1));
}

// A 1-wide gap still ahead does not break a square whose next step fits.
function testSquareBeforeGap() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x !== 25) blocks.push({x: x, y: 10, kind: 'wall'});
    }
    const members = [
        {name: 'A0', x: 24, y: 20, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 20, room: 'W0N1'},
        {name: 'A2', x: 24, y: 21, room: 'W0N1'},
        {name: 'A3', x: 25, y: 21, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members,
        time: 13,
        sq: {phase: 'travel', since: 1, shape: 'file', why: 'choke', needFile: 1},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: wallGrid(blocks),
        facing: 0,
    });
    const dirs = ['A0', 'A1', 'A2', 'A3'].map(function (n) {
        return planned.intents[n] && planned.intents[n].dir;
    });
    assert(dirs[0] && dirs.every(function (d) { return d === dirs[0]; }),
        'the square shares one step while the gap is still ahead, got ' + dirs.join(',') + ' ' + JSON.stringify(planned.intents.A0));
    assert(planned.intents.A0.source !== 'file',
        'file waits until the 2x2 does not fit, got ' + JSON.stringify(planned.intents.A0));
    const against = [
        {name: 'A0', x: 24, y: 11, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 11, room: 'W0N1'},
        {name: 'A2', x: 24, y: 12, room: 'W0N1'},
        {name: 'A3', x: 25, y: 12, room: 'W0N1'},
    ];
    const filed = engine.plan({
        members: against,
        time: 14,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: wallGrid(blocks),
        facing: 0,
    });
    assert(filed.shape === 'file' || filed.why === 'choke' || (filed.intents.A0 && filed.intents.A0.source === 'file'),
        'against the 1-wide row it files, got ' + filed.phase + ' ' + filed.why + ' ' + filed.shape + ' ' + JSON.stringify(filed.intents.A0));
    const clipped = [
        {name: 'A0', x: 24, y: 19, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 19, room: 'W0N1'},
        {name: 'A2', x: 24, y: 20, room: 'W0N1'},
        {name: 'A3', x: 25, y: 20, room: 'W0N1'},
    ];
    const clipWalls = [];
    for (let x = 0; x < 50; x++) {
        if (x === 25 || x === 26) clipWalls.push({x: x, y: 18, kind: 'wall'});
    }
    const shifted = engine.plan({
        members: clipped,
        time: 11,
        sq: {phase: 'travel', since: 1, shape: 'file', why: 'choke', needFile: 1},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: wallGrid(clipWalls),
        facing: 0,
    });
    const shiftDirs = ['A0', 'A1', 'A2', 'A3'].map(function (n) {
        return shifted.intents[n] && shifted.intents[n].dir;
    });
    assert(shifted.intents.A0 && shifted.intents.A0.source !== 'file'
        && shiftDirs[0] && shiftDirs.every(function (d) { return d === shiftDirs[0]; }),
        'one clipped column stays a square, got ' + JSON.stringify(shifted.intents.A0) + ' dirs ' + shiftDirs.join(','));
}

function testExitFatigueWaits() {
    // The exit step itself clears fatigue. A swamp exit with a plain pair
    // beside it is a lane change, not a hold on the swamp columns.
    const body = {movePower: 60, weight: 35};
    const members = [
        {name: 'A0', x: 24, y: 1, room: 'W0N1', leader: true, movePower: body.movePower, weight: body.weight},
        {name: 'A1', x: 25, y: 1, room: 'W0N1', movePower: body.movePower, weight: body.weight},
        {name: 'A2', x: 24, y: 2, room: 'W0N1', movePower: body.movePower, weight: body.weight},
        {name: 'A3', x: 25, y: 2, room: 'W0N1', movePower: body.movePower, weight: body.weight},
    ];
    const cost = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (y === 0 && (x < 20 || x > 30)) return 255;
        if (y === 0 && (x === 24 || x === 25)) return 5;
        return 1;
    };
    const planned = engine.plan({
        members: members,
        time: 4,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: cost,
        facing: 0,
    });
    ['A0', 'A1', 'A2', 'A3'].forEach(function (name) {
        const bodyAt = members.filter(function (m) { return m.name === name; })[0];
        assert(!stepsOntoExit(planned.intents[name], bodyAt.x, bodyAt.y),
            name + ' leaves the swamp exit for another lane, got ' + JSON.stringify(planned.intents[name]));
    });
}

function stepsOntoExit(intent, x, y) {
    const dir = intent && intent.dir || 0;
    const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1][dir] || 0;
    const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1][dir] || 0;
    const nx = x + dx;
    const ny = y + dy;
    return ny <= 0 || ny >= 49 || nx <= 0 || nx >= 49;
}

// Rear is tired on the near side. The front, already one tile off the
// arrival edge, must not walk further inland.
function testFrontWaitsOneRank() {
    const members = [
        {name: 'A0', x: 24, y: 48, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 48, room: 'W0N2'},
        {name: 'A2', x: 24, y: 1, room: 'W0N1', fatigue: 230},
        {name: 'A3', x: 25, y: 1, room: 'W0N1', fatigue: 230},
    ];
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let sq = {
        phase: 'exit-cross', since: 1, shape: 'pack', why: 'crossing',
        cross: {dir: 1, along: 24, from: 'W0N1', to: 'W0N2'},
    };
    for (let t = 1; t <= 4; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq, committed: true,
            dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
        });
        sq = planned.sq;
        assert(planned.intents.A0.dir === 0, 'tick ' + t + ' the front holds one rank ahead, got ' + JSON.stringify(planned.intents.A0));
        assert(planned.intents.A2.dir === 0, 'tick ' + t + ' the tired rear stays off the exit, got ' + JSON.stringify(planned.intents.A2));
        for (let i = 0; i < members.length; i++) {
            const dir = planned.intents[members[i].name] && planned.intents[members[i].name].dir;
            if (!dir) continue;
            members[i].x += DX[dir];
            members[i].y += DY[dir];
        }
    }
    assert(members[0].y === 48 && members[2].y === 1, 'the ranks do not separate, ' + JSON.stringify(members));
}

// Front is parked one rank inland. A tired partner holds the whole 2x2,
// including the fresh rear. A file step that is not the square is not frozen.
function testHalfCrossFollows() {
    const members = [
        {name: 'A0', x: 24, y: 48, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 48, room: 'W0N2'},
        {name: 'A2', x: 24, y: 1, room: 'W0N1'},
        {name: 'A3', x: 25, y: 1, room: 'W0N1', fatigue: 230},
    ];
    const planned = engine.plan({
        members: members,
        time: 7,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'crossing',
            cross: {dir: 1, along: 24, from: 'W0N1', to: 'W0N2'},
        },
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(planned.intents.A0.dir === 0 && planned.intents.A0.reason === 'room',
        'the front holds one rank inland, got ' + JSON.stringify(planned.intents.A0));
    assert(planned.intents.A2.dir === 0,
        'the fresh rear waits with the tired 2x2, got ' + JSON.stringify(planned.intents.A2));
    assert(planned.intents.A3.dir === 0,
        'the tired rear waits for its own fatigue, got ' + JSON.stringify(planned.intents.A3));
    const filing = [
        {name: 'F0', x: 25, y: 19, room: 'W0N1', leader: true, fatigue: 2},
        {name: 'F1', x: 25, y: 20, room: 'W0N1'},
        {name: 'F2', x: 25, y: 21, room: 'W0N1'},
        {name: 'F3', x: 25, y: 22, room: 'W0N1'},
    ];
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x !== 24 && x !== 25) blocks.push({x: x, y: 15, kind: 'wall'});
    }
    const filed = engine.plan({
        members: filing,
        time: 17,
        sq: {phase: 'travel', since: 1, shape: 'file', why: 'choke', needFile: 1},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: wallGrid(blocks),
        facing: 0,
    });
    assert(filed.intents.F1 && filed.intents.F1.dir && filed.intents.F1.source !== 'hold',
        'a fresh file step is not frozen by a tired squadmate, got ' + JSON.stringify(filed.intents.F1));
}

// Screeps transfers on the tick a creep steps onto the exit. The rear must
// take that step on the same tick the front leaves the arrival edge, and a
// swamp under the rear's approach must keep the whole squad off the ring.
function testRollingCrossSameTick() {
    const names = ['A0', 'A1', 'A2', 'A3'];
    const heavy = {movePower: 10, weight: 30};
    const members = [
        {name: 'A0', x: 24, y: 1, room: 'W0N1', leader: true, movePower: heavy.movePower, weight: heavy.weight},
        {name: 'A1', x: 25, y: 1, room: 'W0N1', movePower: heavy.movePower, weight: heavy.weight},
        {name: 'A2', x: 24, y: 2, room: 'W0N1', movePower: heavy.movePower, weight: heavy.weight},
        {name: 'A3', x: 25, y: 2, room: 'W0N1', movePower: heavy.movePower, weight: heavy.weight},
    ];
    const swamp = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (x === 25 && y === 1) return 5;
        return 1;
    };
    const blocked = engine.plan({
        members: members, time: 1,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2', costAt: swamp, facing: 0,
    });
    names.forEach(function (n) {
        const intent = blocked.intents[n];
        const body = members.filter(function (m) { return m.name === n; })[0];
        assert(!stepsOntoExit(intent, body.x, body.y),
            n + ' stays off the ring when the approach tile tires, got ' + JSON.stringify(intent));
    });
    const plain = members.map(function (m) {
        return {name: m.name, x: m.x, y: m.y, room: m.room, leader: m.leader};
    });
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4};
    const first = engine.plan({
        members: plain, time: 1, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
    });
    sq = first.sq;
    applyNorth(plain, first.intents, 'W0N1', 'W0N2');
    const frontIn = plain.filter(function (m) { return m.room === 'W0N2' && m.y === 49; });
    const rearIn = plain.filter(function (m) { return m.room === 'W0N1' && m.y === 1; });
    assert(frontIn.length === 2 && rearIn.length === 2, 'tick 1 transfers the front and parks the rear at y=1, ' + snapshot(plain));
    const second = engine.plan({
        members: plain, time: 2, sq: sq, committed: true,
        dest: 'W0N2', goalRoom: 'W0N2', costAt: engine.openCost(null), facing: 0,
    });
    frontIn.forEach(function (m) {
        assert(second.intents[m.name] && second.intents[m.name].dir === 1 && second.intents[m.name].reason === 'roll-in',
            m.name + ' rolls inland the tick the rear exits, got ' + JSON.stringify(second.intents[m.name]));
    });
    rearIn.forEach(function (m) {
        assert(second.intents[m.name] && second.intents[m.name].dir === 1,
            m.name + ' steps onto the exit the same tick, got ' + JSON.stringify(second.intents[m.name]));
    });
    applyNorth(plain, second.intents, 'W0N1', 'W0N2');
    const ys = plain.map(function (m) { return m.y; }).sort(function (a, b) { return a - b; });
    assert(plain.every(function (m) { return m.room === 'W0N2'; }) && ys[0] === 48 && ys[3] === 49,
        'after that tick the square is one rank apart in the new room, ' + snapshot(plain));
}

// The cross latch is gone. Arrivals are already at y=1 and the other pair is
// still in the previous room. They must keep walking inland, not sit there.
function testRollWithoutLatch() {
    const members = [
        {name: 'A2', x: 24, y: 1, room: 'W0N1'},
        {name: 'A3', x: 25, y: 1, room: 'W0N1'},
        {name: 'A0', x: 24, y: 48, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 48, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members,
        time: 9,
        sq: {phase: 'retreat', since: 1, shape: 'pack', why: 'latched'},
        committed: true,
        retreating: true,
        latch: true,
        intent: 'retreat',
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(planned.intents.A2.dir === 0 && planned.intents.A2.reason === 'room',
        'one tile off the edge waits while the rear is still in the other room, got ' + JSON.stringify(planned.intents.A2));
    assert(planned.intents.A3.dir === 0 && planned.intents.A3.reason === 'room',
        'the other arrival waits with it, got ' + JSON.stringify(planned.intents.A3));
    assert(planned.intents.A2.dir !== 1 && planned.intents.A0.dir !== 1,
        'nobody is sent back through the door, ' + JSON.stringify(planned.intents));
    const deeper = [
        {name: 'A2', x: 24, y: 2, room: 'W0N1'},
        {name: 'A3', x: 25, y: 2, room: 'W0N1'},
        {name: 'A0', x: 24, y: 0, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 0, room: 'W0N1'},
    ];
    const next = engine.plan({
        members: deeper,
        time: 10,
        sq: planned.sq,
        committed: true,
        retreating: true,
        latch: true,
        intent: 'retreat',
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(next.intents.A2.dir === 0 && next.intents.A2.reason === 'reform',
        'once everyone is across, y=2 waits for the square, got ' + JSON.stringify(next.intents.A2));
    assert(next.intents.A0.dir === 5 && next.intents.A0.reason === 'roll-in',
        'the exit tile steps inland, got ' + JSON.stringify(next.intents.A0));
}

function testCatchUpReforms() {
    const members = [
        {name: 'A0', x: 20, y: 20, room: 'W0N1', leader: true},
        {name: 'A1', x: 21, y: 20, room: 'W0N1'},
        {name: 'A2', x: 20, y: 21, room: 'W0N1'},
        {name: 'A3', x: 22, y: 21, room: 'W0N1'},
    ];
    const prev = global.Game;
    global.Game = {
        time: 5,
        rooms: {
            W0N1: {
                find: function () {
                    return [{
                        name: 'invader', id: 'h', my: false, spawning: false, fatigue: 0,
                        pos: {x: 22, y: 20, roomName: 'W0N1'},
                    }];
                },
            },
        },
    };
    const planned = engine.plan({
        members: members,
        time: 5,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', stepDir: 3, squareTicks: 4},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: engine.openCost(null),
        facing: 0,
    });
    global.Game = prev;
    const dirs = ['A0', 'A1', 'A2', 'A3'].map(function (n) { return planned.intents[n] && planned.intents[n].dir; });
    assert(dirs.every(function (d) { return !d; }), 'a foreign body on the landing holds all four, got ' + dirs.join(','));
    assert(!planned.sq.stepDir, 'the failed catch-up does not stay latched, stepDir ' + planned.sq.stepDir);
    assert(planned.intents.A1.reason === 'reform', 'catch-up asks for a re-form, got ' + JSON.stringify(planned.intents.A1));
}

// door-cross s1 t4, s7, and retreat-path s5. The body that shows 230 on a
// swamp is 15 boosted MOVE (effectiveness 60) and 35 other parts:
// 35 * 10 - 2 * 60 = 230, and the same body on plain is 70 - 120 = 0.
// Dividing by MOVE first (ceil(35 * 10 / 60) - 120) is 0, so the old gate
// let the front exit. A body that still has 14 left on plain is weight 20
// and move 13: 40 - 26 = 14.
function testCrossingLanes() {
    const boosted = {movePower: 60, weight: 35};
    const plainTired = {movePower: 13, weight: 20};
    assert(engine.fatigueAfterStep(boosted, 10) === 230, 'swamp fatigue is weight * 10 - 2 * move, got ' + engine.fatigueAfterStep(boosted, 10));
    assert(engine.fatigueAfterStep(boosted, 2) === 0, 'this body is fresh on plain, got ' + engine.fatigueAfterStep(boosted, 2));
    assert(engine.fatigueAfterStep(plainTired, 2) === 14, 'a heavier ratio keeps 14 on plain, got ' + engine.fatigueAfterStep(plainTired, 2));
    const divided = Math.ceil(35 * 10 / 60) - 2 * 60;
    assert(divided <= 0, 'the divided formula is why the t4 gate never fired');

    function squad(stats, room, frontY) {
        const backY = frontY + (frontY < 25 ? 1 : -1);
        return [
            {name: 'A0', x: 24, y: frontY, room: room, leader: true, movePower: stats.movePower, weight: stats.weight, fatigue: stats.fatigue || 0},
            {name: 'A1', x: 25, y: frontY, room: room, movePower: stats.movePower, weight: stats.weight, fatigue: stats.fatigue || 0},
            {name: 'A2', x: 24, y: backY, room: room, movePower: stats.movePower, weight: stats.weight, fatigue: stats.fatigue || 0},
            {name: 'A3', x: 25, y: backY, room: room, movePower: stats.movePower, weight: stats.weight, fatigue: stats.fatigue || 0},
        ];
    }
    function door(edgeY, lo, hi, swamps) {
        const set = Object.create(null);
        for (let i = 0; i < swamps.length; i++) set[swamps[i][0] + ',' + swamps[i][1]] = 1;
        return function (x, y) {
            if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
            if (y === edgeY && (x < lo || x > hi)) return 255;
            if (set[x + ',' + y]) return 5;
            return 1;
        };
    }
    function noExit(planned, members) {
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            assert(!stepsOntoExit(planned.intents[m.name], m.x, m.y),
                m.name + ' stepped onto the exit, got ' + JSON.stringify(planned.intents[m.name]));
        }
    }

    // s1 t4. All four fresh. A3's next tile is 25,1 swamp. A plain pair is in the door.
    const s1 = squad(boosted, 'W0N1', 1);
    const s1plan = engine.plan({
        members: s1, time: 4,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: door(0, 20, 30, [[25, 1]]), facing: 0,
    });
    noExit(s1plan, s1);
    const s1dir = s1plan.intents.A0 && s1plan.intents.A0.dir;
    assert(s1dir && s1dir !== 1, 'the square slides along the edge to a clean lane, dir ' + s1dir + ' ' + JSON.stringify(s1plan.goal));
    assert(s1plan.intents.A3.dir === s1dir, 'the rear slides with the square, got ' + JSON.stringify(s1plan.intents.A3));

    // Same terrain, but the doorway is only the swamp columns. Still a 2x2 roll.
    const forced = engine.plan({
        members: squad(boosted, 'W0N1', 1), time: 4,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: door(0, 24, 25, [[25, 1]]), facing: 0,
    });
    assert(forced.intents.A0.dir === 1 && forced.intents.A3.dir === 1,
        'a swamp-only 2-wide still rolls as a 2x2, got ' + JSON.stringify(forced.intents.A0) + ' ' + JSON.stringify(forced.intents.A3));
    assert(forced.intents.A0.reason !== 'lane-forced' && forced.intents.A3.reason !== 'lane-forced'
        && forced.sq.lane !== 'lane-forced',
        'swamp is a 2x2 roll, not a lane-forced file, got ' + JSON.stringify(forced.intents.A0) + ' lane=' + forced.sq.lane);

    // s7. Swamp on both approach columns, and a clean pair in a wider door.
    const s7 = squad(boosted, 'W0N1', 1);
    const s7plan = engine.plan({
        members: s7, time: 13,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: door(0, 20, 30, [[24, 1], [25, 1]]), facing: 0,
    });
    noExit(s7plan, s7);
    assert(s7plan.intents.A0.dir && s7plan.intents.A0.dir !== 1,
        'both swamp columns slide to a clean lane, got ' + JSON.stringify(s7plan.intents.A0));
    const s7forced = engine.plan({
        members: squad(boosted, 'W0N1', 1), time: 14,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: door(0, 24, 25, [[24, 1], [25, 1]]), facing: 0,
    });
    assert(s7forced.intents.A0.dir === 1 && s7forced.intents.A3.dir === 1
        && s7forced.intents.A0.reason !== 'lane-forced' && s7forced.sq.lane !== 'lane-forced',
        'a door of only swamp columns still rolls as a 2x2, got ' + JSON.stringify(s7forced.intents.A0) + ' lane=' + s7forced.sq.lane);

    // The boosted body, once it is standing on a clean pair, rolls.
    const clean = [
        {name: 'A0', x: 22, y: 1, room: 'W0N1', leader: true, movePower: 60, weight: 35},
        {name: 'A1', x: 23, y: 1, room: 'W0N1', movePower: 60, weight: 35},
        {name: 'A2', x: 22, y: 2, room: 'W0N1', movePower: 60, weight: 35},
        {name: 'A3', x: 23, y: 2, room: 'W0N1', movePower: 60, weight: 35},
    ];
    const rolled = engine.plan({
        members: clean, time: 5,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        costAt: door(0, 20, 30, [[25, 1]]), facing: 0,
    });
    assert(rolled.intents.A0.dir === 1 && rolled.intents.A2.dir === 1 && rolled.intents.A0.reason !== 'lane-forced',
        'a clean lane rolls, got ' + JSON.stringify(rolled.intents.A0) + ' ' + JSON.stringify(rolled.intents.A2));

    // Two live XZHO2 MOVE are effectiveness 8. Weight 35 keeps 54 on plain,
    // and hits are floored, so waiting never clears it. The square crosses
    // and logs body-forced instead of sitting under fire.
    const south = door(49, 20, 30, []);
    const damaged = [
        {name: 'A0', x: 24, y: 47, room: 'W0N2', leader: true, movePower: 8, weight: 35},
        {name: 'A1', x: 25, y: 47, room: 'W0N2', movePower: 8, weight: 35},
        {name: 'A2', x: 24, y: 48, room: 'W0N2', movePower: 8, weight: 35},
        {name: 'A3', x: 25, y: 48, room: 'W0N2', movePower: 8, weight: 35},
    ];
    const bodyCross = engine.plan({
        members: damaged, time: 8,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, retreating: true, intent: 'retreat',
        dest: 'W0N1', goalRoom: 'W0N1', costAt: south, facing: 0,
    });
    assert(engine.fatigueAfterStep({movePower: 8, weight: 35}, 2) === 54, 'two live boosted MOVE keep 54 on plain');
    assert(bodyCross.intents.A0.dir === 5 && bodyCross.intents.A0.reason === 'body-forced',
        'a leftover that cannot decay still crosses, got ' + JSON.stringify(bodyCross.intents.A0));
    assert((bodyCross.intents.A1.predict || '').indexOf('approach54') !== -1,
        'the prediction records the plain leftover, got ' + bodyCross.intents.A1.predict);

    // Front already across, rear on the approach at fatigue 0. The exit step
    // itself is free, so the rear follows even when the later roll-in tires.
    const follow = [
        {name: 'A0', x: 21, y: 48, room: 'W0N2', leader: true, movePower: 8, weight: 35},
        {name: 'A1', x: 22, y: 48, room: 'W0N2', movePower: 8, weight: 35},
        {name: 'A2', x: 21, y: 1, room: 'W0N1', movePower: 8, weight: 35},
        {name: 'A3', x: 22, y: 1, room: 'W0N1', movePower: 8, weight: 35},
    ];
    const followed = engine.plan({
        members: follow, time: 9,
        sq: {
            phase: 'exit-cross', since: 1, shape: 'pack', why: 'cross',
            cross: {dir: 5, along: 21, from: 'W0N2', to: 'W0N1'},
        },
        committed: true, retreating: true, intent: 'retreat',
        dest: 'W0N1', goalRoom: 'W0N1', costAt: south, facing: 0,
    });
    assert(followed.intents.A0.dir === 5 && followed.intents.A1.dir === 5,
        'a fresh rear steps onto the exit behind the front, got ' + JSON.stringify(followed.intents.A0) + ' ' + JSON.stringify(followed.intents.A1));

    // The 14 is current fatigue on a body that is fresh once it wears off.
    const lagging = squad(boosted, 'W0N2', 48);
    lagging[1].fatigue = 14;
    const waiting = engine.plan({
        members: lagging, time: 26,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4},
        committed: true, retreating: true, intent: 'retreat',
        dest: 'W0N1', goalRoom: 'W0N1',
        costAt: door(49, 20, 30, []), facing: 0,
    });
    noExit(waiting, lagging);
    assert(waiting.intents.A0.dir === 0 && waiting.intents.A1.dir === 0,
        'a body at 14 holds the exit, got ' + JSON.stringify(waiting.intents.A1));
    lagging[1].fatigue = 0;
    const resumed = engine.plan({
        members: lagging, time: 27,
        sq: waiting.sq, committed: true, retreating: true, intent: 'retreat',
        dest: 'W0N1', goalRoom: 'W0N1',
        costAt: door(49, 20, 30, []), facing: 0,
    });
    assert(resumed.intents.A0.dir === 5 && resumed.intents.A2.dir === 5,
        'once the 14 is gone the south roll starts, got ' + JSON.stringify(resumed.intents.A0) + ' ' + JSON.stringify(resumed.intents.A2));
}

// Towers at y=10. Damage is flat past range 20, so a nearest-quiet anchor
// stops the square at y=30. The goal is the far side of that flat zone.
// Seed 4 starts unformed on the south edge. Reform used to walk that square
// east along the wall. A retreat goes to the home door.
function testUnformedRetreatDoor() {
    const members = [
        {name: 'A0', x: 24, y: 44, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 44, room: 'W0N2'},
        {name: 'A2', x: 24, y: 45, room: 'W0N2'},
        {name: 'A3', x: 26, y: 46, room: 'W0N2'},
    ];
    const blocks = [{x: 28, y: 47}, {x: 29, y: 47}, {x: 30, y: 47}, {x: 28, y: 48}, {x: 29, y: 48}, {x: 30, y: 48}];
    const cost = function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return 255;
        if (y === 49 && (x < 24 || x > 26)) return 255;
        for (let i = 0; i < blocks.length; i++) if (blocks[i].x === x && blocks[i].y === y) return 255;
        return 1;
    };
    let east = 0;
    let south = 0;
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    for (let t = 2; t <= 8; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq,
            committed: true, retreating: true, intent: 'retreat', latch: true,
            dest: 'W0N2', goalRoom: 'W0N1', safeRoom: 'W0N1',
            costAt: cost, facing: 0,
        });
        sq = planned.sq;
        const dir = planned.intents.A0 && planned.intents.A0.dir;
        if (dir === 3) east++;
        if (dir === 4 || dir === 5 || dir === 6) south++;
        const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
        const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
        for (let i = 0; i < members.length; i++) {
            const step = planned.intents[members[i].name];
            const d = step && step.dir;
            if (!d) continue;
            const nx = members[i].x + DX[d];
            const ny = members[i].y + DY[d];
            if (nx < 1 || ny < 1 || nx > 48 || ny > 48) continue;
            if (cost(nx, ny) >= 255) continue;
            members[i].x = nx;
            members[i].y = ny;
        }
    }
    const meanX = (members[0].x + members[1].x + members[2].x + members[3].x) / 4;
    assert(south > 0 && east === 0 && meanX < 30,
        'an unformed retreat steps to the south door, east ' + east + ' south ' + south + ' x ' + meanX + ' ' + snapshot(members));
}

function testPullbackKeepsGoing() {
    const members = [
        {name: 'A0', x: 24, y: 30, room: 'W0N2', leader: true},
        {name: 'A1', x: 25, y: 30, room: 'W0N2'},
        {name: 'A2', x: 24, y: 31, room: 'W0N2'},
        {name: 'A3', x: 25, y: 31, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members, time: 18,
        sq: {phase: 'retreat', since: 6, shape: 'pack', why: 'pullback', squareTicks: 4},
        committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        intent: 'pullback',
        pullback: {towers: [{x: 24, y: 10, mult: 1}], threats: []},
        costAt: engine.openCost(null), facing: 0,
    });
    const tower = {x: 24, y: 10};
    const goal = planned.goal;
    assert(goal && Math.max(Math.abs(goal.x - tower.x), Math.abs(goal.y - tower.y)) >= 30,
        'the pullback goal is the far side of the towers, ' + JSON.stringify(goal));
    assert(planned.intents.A0.dir,
        'the square keeps walking to that goal, got ' + JSON.stringify(planned.intents.A0));
    members[0].x = goal.x; members[0].y = goal.y;
    members[1].x = goal.x + 1; members[1].y = goal.y;
    members[2].x = goal.x; members[2].y = goal.y + 1;
    members[3].x = goal.x + 1; members[3].y = goal.y + 1;
    const arrived = engine.plan({
        members: members, time: 40,
        sq: planned.sq, committed: true, dest: 'W0N2', goalRoom: 'W0N2',
        intent: 'pullback',
        pullback: {towers: [{x: 24, y: 10, mult: 1}], threats: []},
        costAt: engine.openCost(null), facing: 0,
    });
    assert(arrived.intents.A0.dir === 0 && arrived.intents.A0.reason === 'pullback',
        'holding at the goal says why, got ' + JSON.stringify(arrived.intents.A0));
}

function testFormedLandingYield() {
    engine.resetHeap();
    global.OK = 0;
    global.FIND_CREEPS = 2;
    global.FIND_STRUCTURES = 1;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    const drone = {
        name: 'dro1664', id: 'dro1664', my: true, spawning: false, fatigue: 0,
        memory: {role: 'drone'},
        pos: {x: 20, y: 19, roomName: 'W0N1'},
        move: function (dir) { this._dir = dir; return 0; },
    };
    global.Game = {
        time: 3,
        rooms: {
            W0N1: {
                name: 'W0N1',
                find: function (kind) { return kind === 1 ? [] : [drone]; },
            },
        },
        map: {getRoomTerrain: function () { return {get: function () { return 0; }}; }},
        getObjectById: function () { return null; },
    };
    global.Memory = {};
    const squad = [];
    const spots = [{n: 'Q0', x: 20, y: 20, leader: true}, {n: 'Q1', x: 21, y: 20}, {n: 'Q2', x: 20, y: 21}, {n: 'Q3', x: 21, y: 21}];
    for (let i = 0; i < spots.length; i++) {
        const s = spots[i];
        squad.push({
            id: s.n, name: s.n, hits: 1000, hitsMax: 1000, fatigue: 0, spawning: false,
            body: [{type: 'move', hits: 100}, {type: 'move', hits: 100}, {type: 'move', hits: 100}, {type: 'move', hits: 100}],
            memory: {leader: !!s.leader, destination: 'W0N2', sq: {}, misc: {}},
            pos: {x: s.x, y: s.y, roomName: 'W0N1'},
            move: function (dir) { this._dir = dir; return 0; },
        });
    }
    const role = {creep: squad[0], squadForWave: function () { return squad; }, isSquadCommitted: function () { return true; }};
    engine.run(role);
    const dirs = squad.map(function (c) { return c._dir || 0; });
    const same = dirs.every(function (d) { return d === dirs[0]; });
    assert(same, 'a formed step stays one dir when a drone is on the landing, got ' + dirs.join(','));
    // The drone stands ON the landing: it is asked to leave and the whole
    // square holds this tick (no body steps while its mates cannot).
    assert(drone._dir, 'our drone is shoved off the landing the squad is taking');
    assert(dirs.every(function (d) { return d === 0; }) || dirs[0] === 1, 'a landing still holding a creep means the square holds, got ' + dirs.join(','));
}

function testAssembleThroughOwnHaulers() {
    // Dojo SB-24 r18 seed 10: form-up / reform oscillate / squad-still at
    // W0N1 31,3 29,3 30,2 25,2. Travel already treated shove-able own creeps
    // as passable (#264 then stopped yielding finished bodies, so those
    // haulers stayed on the nearby 2×2). Assemble still used hard cost, so
    // every nearby square looked walled and the wave reversed for 150 ticks.
    // run() already passes doorCost=ownPass; forming must use it too.
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    const swampCh = '.';
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    function mkHau(id, x, y) {
        return {
            id: id, name: id, my: true, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: 0,
            memory: {role: 'remoteHauler'},
            hasActiveBodyparts: function () { return true; },
            move: function () { return 0; },
        };
    }
    const own = [
        mkHau('h1', 28, 2), mkHau('h2', 29, 2), mkHau('h3', 30, 3),
        mkHau('h4', 31, 2), mkHau('h5', 28, 3),
    ];
    const prevGame = global.Game;
    const prevFind = global.FIND_CREEPS;
    const prevSites = global.FIND_CONSTRUCTION_SITES;
    const prevWall = global.TERRAIN_MASK_WALL;
    const prevSwamp = global.TERRAIN_MASK_SWAMP;
    global.FIND_CREEPS = 101;
    global.FIND_CONSTRUCTION_SITES = 111;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    global.Game = {
        time: 900,
        map: {getRoomTerrain: function () {
            return {get: function (x, y) {
                const ch = (rows[y] || '')[x] || 'X';
                if (wallCh.indexOf(ch) >= 0) return 1;
                if (swampCh.indexOf(ch) >= 0) return 2;
                return 0;
            }};
        }},
        rooms: {W0N1: {find: function (t) { return t === 101 ? own : []; }}},
    };
    engine.resetHeap();
    const hard = engine.costFor('W0N1', {});
    const soft = engine.costFor('W0N1', {}, {ownPass: true});
    const members = [
        {name: 'lsq8755', x: 31, y: 3, room: 'W0N1', leader: true},
        {name: 'lsq8862', x: 29, y: 3, room: 'W0N1'},
        {name: 'lsq8717', x: 30, y: 2, room: 'W0N1'},
        {name: 'lsq8527', x: 25, y: 2, room: 'W0N1'},
    ];
    let sq = {phase: 'forming', since: 1};
    let squareAt = -1;
    let reversed = 0;
    const hist = [];
    for (let t = 0; t < 20 && squareAt < 0; t++) {
        const planned = engine.plan({
            members: members, time: 900 + t, sq: sq,
            committed: false, dest: 'W0N4', goalRoom: 'W0N1', colony: 'W0N1',
            costAt: hard, doorCost: soft, facing: 0,
        });
        sq = planned.sq || sq;
        const snap = members.map(function (m) { return m.x + ',' + m.y; });
        for (let i = 0; i < members.length; i++) {
            const step = planned.intents[members[i].name];
            const dir = step && step.dir || 0;
            if (!dir) continue;
            members[i].x += DX[dir];
            members[i].y += DY[dir];
        }
        if (hist.length >= 2) {
            const back = hist[hist.length - 2];
            const prev = hist[hist.length - 1];
            let flip = 0;
            for (let i = 0; i < snap.length; i++) {
                if (snap[i] === back[i] && snap[i] !== prev[i]) flip++;
            }
            if (flip) reversed++;
        }
        hist.push(snap);
        if (engine.isSquare(members)) squareAt = t;
    }
    global.Game = prevGame;
    global.FIND_CREEPS = prevFind;
    global.FIND_CONSTRUCTION_SITES = prevSites;
    global.TERRAIN_MASK_WALL = prevWall;
    global.TERRAIN_MASK_SWAMP = prevSwamp;
    assert(squareAt >= 0 && squareAt <= 8,
        'r18 seed 10 forms a 2x2 through shove-able haulers, squareAt=' + squareAt
        + ' reversed=' + reversed + ' end=' + members.map(function (m) {
            return m.name + '@' + m.x + ',' + m.y;
        }).join(' '));
    assert(reversed <= 2, 'assemble does not reverse through those haulers, reversed=' + reversed);
}

testAssembleThroughOwnHaulers();
testExitAlignThroughOwnHaulers();
testDoorAlignDoesNotTurnOff();
testBlockedCatchupReforms();

function bootW0N1(own) {
    const rows = require('./fixtures/w0n1-home-map.json');
    const wallCh = 'XeSTMWLkFPNO#';
    const swampCh = '.';
    engine.resetHeap();
    global.FIND_CREEPS = 101;
    global.FIND_CONSTRUCTION_SITES = 111;
    global.FIND_STRUCTURES = 1;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    global.Game = {
        time: 900,
        map: {getRoomTerrain: function () {
            return {get: function (x, y) {
                const ch = (rows[y] || '')[x] || 'X';
                if (wallCh.indexOf(ch) >= 0) return 1;
                if (swampCh.indexOf(ch) >= 0) return 2;
                return 0;
            }};
        }},
        rooms: {W0N1: {name: 'W0N1', find: function (t) { return t === 101 ? (own || []) : []; }}},
    };
    return {
        hard: engine.costFor('W0N1', {}),
        soft: engine.costFor('W0N1', {}, {ownPass: true}),
    };
}

function mkApproachHauler(id, x, y) {
    return {
        id: id, name: id, my: true, pos: {x: x, y: y, roomName: 'W0N1'}, fatigue: 0,
        memory: {role: 'remoteHauler'},
        hasActiveBodyparts: function () { return true; },
        move: function () { return 0; },
    };
}

function terrainBlocked(x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return true;
    const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    try {
        return !!(Game.map.getRoomTerrain('W0N1').get(x, y) & wall);
    } catch (e) {
        return false;
    }
}

function applyTerrainStep(members, intents) {
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let moved = 0;
    let blocked = 0;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const step = intents[m.name];
        const dir = step && step.dir || 0;
        if (!dir) continue;
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        if (ny < 0) {
            m.y = 49;
            m.x = nx;
            m.room = 'W0N2';
            moved++;
            continue;
        }
        if (nx < 0 || nx > 49 || ny > 49 || terrainBlocked(nx, ny)) {
            blocked++;
            continue;
        }
        m.x = nx;
        m.y = ny;
        moved++;
    }
    return {moved: moved, blocked: blocked};
}

function testExitAlignThroughOwnHaulers() {
    // Dojo SB-24 r19 seed 1: the 2x2 was lining up on W0N1 north while remote
    // haulers sat on the approach road. Align still used hard cost, so a
    // healer pack-moved onto a mate (move-stuck / oscillate) even though
    // assemble already treated those haulers as shove-able (#267).
    const prevGame = global.Game;
    const prevFind = global.FIND_CREEPS;
    const prevSites = global.FIND_CONSTRUCTION_SITES;
    const prevWall = global.TERRAIN_MASK_WALL;
    const prevSwamp = global.TERRAIN_MASK_SWAMP;
    const own = [
        mkApproachHauler('rHu8179', 28, 2),
        mkApproachHauler('rHu8606', 29, 2),
        mkApproachHauler('rHu8183', 30, 3),
        mkApproachHauler('h4', 31, 2),
    ];
    const costs = bootW0N1(own);
    const members = [
        {name: 'lsq8412', x: 32, y: 3, room: 'W0N1', leader: true},
        {name: 'lsq8536', x: 33, y: 3, room: 'W0N1'},
        {name: 'lsq8845', x: 32, y: 4, room: 'W0N1'},
        {name: 'lsq8816', x: 33, y: 4, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4};
    let overlap = 0;
    let reversed = 0;
    let aligned = -1;
    const hist = [];
    for (let t = 0; t < 24 && aligned < 0; t++) {
        const planned = engine.plan({
            members: members, time: 890 + t, sq: sq, committed: true,
            dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
            costAt: costs.hard, doorCost: costs.soft, facing: 0,
        });
        sq = planned.sq || sq;
        const snap = members.map(function (m) { return m.x + ',' + m.y; });
        applyTerrainStep(members, planned.intents);
        const seen = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            const key = members[i].x + ',' + members[i].y;
            if (seen[key]) overlap++;
            seen[key] = 1;
        }
        if (hist.length >= 2) {
            const back = hist[hist.length - 2];
            let flip = 0;
            for (let i = 0; i < snap.length; i++) {
                if (snap[i] === back[i] && snap[i] !== hist[hist.length - 1][i]) flip++;
            }
            if (flip) reversed++;
        }
        hist.push(snap);
        let minX = 49;
        let maxX = 0;
        let minY = 49;
        for (let i = 0; i < members.length; i++) {
            if (members[i].x < minX) minX = members[i].x;
            if (members[i].x > maxX) maxX = members[i].x;
            if (members[i].y < minY) minY = members[i].y;
            assert(members[i].y < 6, 'align through haulers does not walk into the wall pocket, ' +
                members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
        }
        if (engine.isSquare(members) && minY === 1 && minX >= 25 && maxX <= 27) aligned = t;
    }
    global.Game = prevGame;
    global.FIND_CREEPS = prevFind;
    global.FIND_CONSTRUCTION_SITES = prevSites;
    global.TERRAIN_MASK_WALL = prevWall;
    global.TERRAIN_MASK_SWAMP = prevSwamp;
    assert(overlap === 0, 'exit-align through own haulers does not stack two bodies on one tile, overlap=' + overlap);
    assert(reversed <= 2, 'exit-align through own haulers does not oscillate, reversed=' + reversed);
    assert(aligned >= 0, 'exit-align through own haulers reaches the off-door 2x2, aligned=' + aligned
        + ' end=' + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
}

function testDoorAlignDoesNotTurnOff() {
    // Dojo SB-24 r19 seed 2: square at W0N1 32-33,3-4 turned west then SW off
    // the north door line into the wall pocket (next-tile 28,4 / 23,8). Align
    // may close or side-slide; it must not walk inland.
    const prevGame = global.Game;
    const prevFind = global.FIND_CREEPS;
    const prevSites = global.FIND_CONSTRUCTION_SITES;
    const prevWall = global.TERRAIN_MASK_WALL;
    const prevSwamp = global.TERRAIN_MASK_SWAMP;
    const costs = bootW0N1([]);
    const members = [
        {name: 'a', x: 32, y: 3, room: 'W0N1', leader: true},
        {name: 'b', x: 33, y: 3, room: 'W0N1'},
        {name: 'c', x: 32, y: 4, room: 'W0N1'},
        {name: 'd', x: 33, y: 4, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4};
    let aligned = -1;
    const inland = [];
    for (let t = 0; t < 24 && aligned < 0; t++) {
        const planned = engine.plan({
            members: members, time: 900 + t, sq: sq, committed: true,
            dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
            costAt: costs.hard, doorCost: costs.soft, facing: 0,
        });
        sq = planned.sq || sq;
        if (engine.isSquare(members)) {
            const dirs = members.map(function (m) {
                return planned.intents[m.name] && planned.intents[m.name].dir || 0;
            });
            const shared = dirs[0];
            const same = dirs.every(function (d) { return d === shared; });
            if (same && (shared === 5 || shared === 6)) {
                inland.push('t' + t + '=dir' + shared);
            }
        }
        applyTerrainStep(members, planned.intents);
        let minX = 49;
        let maxX = 0;
        let minY = 49;
        for (let i = 0; i < members.length; i++) {
            if (members[i].x < minX) minX = members[i].x;
            if (members[i].x > maxX) maxX = members[i].x;
            if (members[i].y < minY) minY = members[i].y;
        }
        if (engine.isSquare(members) && minY === 1 && minX >= 25 && maxX <= 27) aligned = t;
    }
    global.Game = prevGame;
    global.FIND_CREEPS = prevFind;
    global.FIND_CONSTRUCTION_SITES = prevSites;
    global.TERRAIN_MASK_WALL = prevWall;
    global.TERRAIN_MASK_SWAMP = prevSwamp;
    assert(!inland.length, 'a lined-up pack does not turn inland off the door, ' + inland.join(' '));
    assert(aligned >= 0, 'the square reaches the off-door 2x2, aligned=' + aligned
        + ' end=' + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
}

function testBlockedCatchupReforms() {
    // Dojo SB-24 r19 seed 2: after the pack left the door line, catchup kept
    // issuing dir 6 into walls (lsq8146 29,3→28,4, lsq8421 24,7→23,8) for
    // 25 ticks of squad-still. A terrain-blocked catchup drops that dir
    // the same way a foreign body on the landing already did.
    const prevGame = global.Game;
    const prevFind = global.FIND_CREEPS;
    const prevSites = global.FIND_CONSTRUCTION_SITES;
    const prevWall = global.TERRAIN_MASK_WALL;
    const prevSwamp = global.TERRAIN_MASK_SWAMP;
    const costs = bootW0N1([]);
    const members = [
        {name: 'lsq8928', x: 23, y: 7, room: 'W0N1', leader: true},
        {name: 'lsq8421', x: 24, y: 7, room: 'W0N1'},
        {name: 'lsq8136', x: 25, y: 6, room: 'W0N1'},
        {name: 'lsq8146', x: 29, y: 3, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members, time: 935, committed: true, dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
        costAt: costs.hard, doorCost: costs.soft, facing: 0,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', stepDir: 6},
    });
    const names = ['lsq8928', 'lsq8421', 'lsq8136', 'lsq8146'];
    const dirs = names.map(function (n) { return planned.intents[n] && planned.intents[n].dir || 0; });
    assert(dirs.every(function (d) { return !d; }),
        'a catchup into a terrain wall holds, got ' + dirs.join(','));
    assert(!planned.sq.stepDir, 'the blocked catchup does not stay latched, stepDir ' + planned.sq.stepDir);
    assert(planned.intents.lsq8421 && planned.intents.lsq8421.reason === 'reform',
        'blocked catchup asks for a re-form, got ' + JSON.stringify(planned.intents.lsq8421));

    let sq = planned.sq;
    let recovered = false;
    let wallSteps = 0;
    for (let t = 1; t <= 20; t++) {
        const next = engine.plan({
            members: members, time: 935 + t, sq: sq, committed: true,
            dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
            costAt: costs.hard, doorCost: costs.soft, facing: 0,
        });
        sq = next.sq || sq;
        const applied = applyTerrainStep(members, next.intents);
        wallSteps += applied.blocked;
        if (engine.isSquare(members)) {
            recovered = true;
            break;
        }
        let minY = 49;
        for (let i = 0; i < members.length; i++) {
            if (members[i].y < minY) minY = members[i].y;
        }
        if (minY <= 2) {
            recovered = true;
            break;
        }
    }
    global.Game = prevGame;
    global.FIND_CREEPS = prevFind;
    global.FIND_CONSTRUCTION_SITES = prevSites;
    global.TERRAIN_MASK_WALL = prevWall;
    global.TERRAIN_MASK_SWAMP = prevSwamp;
    assert(!wallSteps, 'recovery does not keep stepping into walls, wallSteps=' + wallSteps);
    assert(recovered, 'after a blocked catchup the squad reforms toward the door, end='
        + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
}

// Dojo SB-24 r18: while waitFor is still filling, vacate/boost already moved
// the body. Assemble file:move was a second intent; hold cancelOrder stuck
// it for 90-200 ticks (default/s1/s2/s7/s9).
function testR18FormingOneIntent() {
    function boot() {
        engine.resetHeap();
        global.OK = 0;
        global.FIND_CREEPS = 2;
        global.FIND_STRUCTURES = 1;
        global.TERRAIN_MASK_WALL = 1;
        global.TERRAIN_MASK_SWAMP = 2;
        global.Memory = {};
        global.Game = {
            time: 538,
            rooms: {
                W0N1: {name: 'W0N1', find: function () { return []; }},
            },
            map: {getRoomTerrain: function () { return {get: function () { return 0; }}; }},
            getObjectById: function () { return null; },
        };
    }
    function body(spec) {
        const c = {
            id: spec.name,
            name: spec.name,
            hits: 1000,
            hitsMax: 1000,
            fatigue: 0,
            spawning: false,
            body: [{type: 'move', hits: 100}, {type: 'work', hits: 100}],
            memory: {
                leader: !!spec.leader,
                destination: 'W0N4',
                colony: 'W0N1',
                sq: {},
                misc: {waitFor: spec.waitFor || 4, formColony: 'W0N1'},
            },
            pos: {x: spec.x, y: spec.y, roomName: 'W0N1'},
            _dir: 0,
            _cancels: 0,
            move: function (dir) { this._dir = dir; return 0; },
            cancelOrder: function () { this._cancels++; return 0; },
        };
        return c;
    }

    boot();
    const incoming = [
        body({name: 'lsq8460', x: 34, y: 29, leader: true}),
        body({name: 'lsq8412', x: 34, y: 30}),
        body({name: 'lsq8536', x: 35, y: 29}),
    ];
    engine.run({
        creep: incoming[0],
        squadForWave: function () { return incoming; },
        isSquadCommitted: function () { return false; },
    });
    for (let i = 0; i < incoming.length; i++) {
        assert(!incoming[i]._dir, incoming[i].name + ' must not take assemble file:move while waitFor is filling, got ' + incoming[i]._dir);
        assert(incoming[i]._cancels === 0, incoming[i].name + ' hold must not cancelOrder a forming walk, got ' + incoming[i]._cancels);
    }

    boot();
    const full = [
        body({name: 'L', x: 34, y: 29, leader: true}),
        body({name: 'a', x: 34, y: 30}),
        body({name: 'b', x: 35, y: 29}),
        body({name: 'c', x: 32, y: 29}),
    ];
    full[3]._movedThisTick = Game.time;
    engine.run({
        creep: full[0],
        squadForWave: function () { return full; },
        isSquadCommitted: function () { return false; },
    });
    assert(full[3]._dir === 0, 'a body that already shibMoved this tick must not also take file:move, got ' + full[3]._dir);
    assert(full[3]._cancels === 0, 'that body must not be cancelOrdered either');
    for (let i = 0; i < full.length; i++) {
        assert(full[i]._cancels === 0, full[i].name + ' hold must not cancelOrder, got ' + full[i]._cancels);
    }

    assert(shape.engineIssueBlocked({
        waveOpen: false, committed: false, waitFor: 4, live: 3,
    }) === true, 'engineIssueBlocked matches the incoming waitFor skip');
    assert(shape.engineIssueBlocked({
        waveOpen: false, committed: false, waitFor: 4, live: 4, movedTick: 538, now: 538,
    }) === true, 'engineIssueBlocked matches the already-moved skip');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('squad engine ok');
