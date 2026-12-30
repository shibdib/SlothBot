'use strict';
// Slice 3: saved reform/stage is dropped unless slotFormOk. pickAnchor never
// returns a swamp or spawn 2×2. W0N1 24–26,14–16 leaves swamp. Dest engage
// on swamp is unchanged. Run: node test/squad-anchor-validity-harness.js
const assert = require('assert');
const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));

const rows = require('./fixtures/w0n1-home-map.json');
const wallCh = 'XeSTMWLkFPNO#';
const swampCh = '.';

function bootW0N1() {
    engine.resetHeap();
    global.FIND_CREEPS = 101;
    global.FIND_CONSTRUCTION_SITES = 111;
    global.FIND_STRUCTURES = 1;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    global.Game = {
        time: 800,
        map: {getRoomTerrain: function () {
            return {get: function (x, y) {
                const ch = (rows[y] || '')[x] || 'X';
                if (wallCh.indexOf(ch) >= 0) return 1;
                if (swampCh.indexOf(ch) >= 0) return 2;
                return 0;
            }};
        }},
        rooms: {W0N1: {name: 'W0N1', find: function () { return []; }}},
    };
    return engine.costFor('W0N1', {});
}

function isSwamp(costAt, x, y) {
    return costAt(x, y) === engine.SWAMP;
}

function quadOnSwamp(costAt, ax, ay) {
    const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]];
    for (let i = 0; i < tiles.length; i++) {
        if (isSwamp(costAt, ax + tiles[i][0], ay + tiles[i][1])) return true;
    }
    return false;
}

function nearSpawn(ax, ay, hubs) {
    const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]];
    for (let i = 0; i < tiles.length; i++) {
        const tx = ax + tiles[i][0];
        const ty = ay + tiles[i][1];
        for (let h = 0; h < hubs.length; h++) {
            const dx = tx > hubs[h].x ? tx - hubs[h].x : hubs[h].x - tx;
            const dy = ty > hubs[h].y ? ty - hubs[h].y : hubs[h].y - ty;
            if ((dx > dy ? dx : dy) <= 2) return true;
        }
    }
    return false;
}

const costAt = bootW0N1();
const hubs = [{x: 24, y: 24}, {x: 20, y: 18}];
const formOpts = {avoidSwamp: true, avoidRoad: true, hubs: hubs};

// pickAnchor: centroid in the 24–26,14–16 band is not a swamp or spawn 2×2.
{
    const members = [
        {name: 'A', x: 24, y: 14, room: 'W0N1'},
        {name: 'B', x: 25, y: 15, room: 'W0N1'},
        {name: 'C', x: 26, y: 16, room: 'W0N1'},
        {name: 'D', x: 24, y: 16, room: 'W0N1'},
    ];
    const anchor = engine.pickAnchor(members, costAt, 3, formOpts);
    assert.ok(anchor, 'pickAnchor returns an anchor');
    assert.ok(!quadOnSwamp(costAt, anchor.x, anchor.y),
        'pickAnchor does not return swamp 2x2 at ' + anchor.x + ',' + anchor.y);
    assert.ok(!nearSpawn(anchor.x, anchor.y, hubs),
        'pickAnchor does not return a spawn-apron 2x2 at ' + anchor.x + ',' + anchor.y);
    assert.ok(engine.slotFormOk(anchor.x, anchor.y, costAt, formOpts),
        'pickAnchor passes slotFormOk');
}

// Saved swamp reform at home is dropped; the 24–26,14–16 bodies leave swamp.
{
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const members = [
        {name: 'A', x: 24, y: 14, room: 'W0N1', leader: true, fatigue: 0},
        {name: 'B', x: 25, y: 15, room: 'W0N1', fatigue: 0},
        {name: 'C', x: 26, y: 16, room: 'W0N1', fatigue: 0},
        {name: 'D', x: 24, y: 16, room: 'W0N1', fatigue: 0},
    ];
    let sq = {
        phase: 'reform', since: 1, shape: 'pack', why: 'inland',
        reform: {
            ax: 27, ay: 16,
            assign: {A: {x: 27, y: 16}, B: {x: 28, y: 16}, C: {x: 27, y: 17}, D: {x: 28, y: 17}},
        },
    };
    assert.ok(quadOnSwamp(costAt, 27, 16), 'the leftover saved 2x2 is swamp');
    let left = false;
    for (let t = 1; t <= 20; t++) {
        const planned = engine.plan({
            members: members, time: 800 + t, sq: sq, committed: true,
            dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1', hubs: hubs,
            costAt: costAt, facing: 0,
        });
        sq = planned.sq;
        const reform = sq && sq.reform;
        if (reform) {
            assert.ok(!quadOnSwamp(costAt, reform.ax, reform.ay),
                'tick ' + t + ' saved reform is not swamp, ' + reform.ax + ',' + reform.ay);
            assert.ok(!nearSpawn(reform.ax, reform.ay, hubs),
                'tick ' + t + ' saved reform is not on the spawn apron, ' + reform.ax + ',' + reform.ay);
        }
        for (let i = 0; i < members.length; i++) {
            const step = planned.intents[members[i].name];
            const dir = step && step.dir || 0;
            if (!dir) continue;
            const nx = members[i].x + DX[dir];
            const ny = members[i].y + DY[dir];
            if (nx < 1 || ny < 1 || nx > 48 || ny > 48) continue;
            if (costAt(nx, ny) >= engine.BLOCKED) continue;
            members[i].x = nx;
            members[i].y = ny;
        }
        let swamp = false;
        for (let i = 0; i < members.length; i++) {
            if (isSwamp(costAt, members[i].x, members[i].y)) swamp = true;
        }
        if (!swamp) {
            left = true;
            break;
        }
    }
    assert.ok(left, 'W0N1 24-26,14-16 leaves swamp, end='
        + members.map(function (m) { return m.name + '@' + m.x + ',' + m.y; }).join(' '));
}

// Dest engage: a swamp 2×2 in the target stays put. Home form filters must
// not yank dest combat off swamp.
{
    const swampCost = engine.openCost(function (x, y) {
        if (x >= 22 && x <= 23 && y >= 46 && y <= 47) return 5;
        return 'plain';
    });
    const members = [
        {name: 'A0', x: 22, y: 46, room: 'W0N4', leader: true, fatigue: 0},
        {name: 'A1', x: 23, y: 46, room: 'W0N4', fatigue: 0},
        {name: 'A2', x: 22, y: 47, room: 'W0N4', fatigue: 0},
        {name: 'A3', x: 23, y: 47, room: 'W0N4', fatigue: 0},
    ];
    const planned = engine.plan({
        members: members, time: 40,
        sq: {
            phase: 'engage', since: 10, shape: 'pack', why: 'fight', squareTicks: 4, fittingTicks: 4,
            reform: {
                ax: 22, ay: 46,
                assign: {A0: {x: 22, y: 46}, A1: {x: 23, y: 46}, A2: {x: 22, y: 47}, A3: {x: 23, y: 47}},
            },
        },
        committed: true, dest: 'W0N4', goalRoom: 'W0N4', colony: 'W0N1',
        goal: {x: 22, y: 46, range: 3},
        costAt: swampCost, facing: 0,
    });
    assert.strictEqual(planned.phase, 'engage', 'dest swamp square stays in engage, got ' + planned.phase);
    const reform = planned.sq && planned.sq.reform;
    if (reform) {
        assert.ok(quadOnSwamp(swampCost, reform.ax, reform.ay) || (reform.ax === 22 && reform.ay === 46),
            'dest engage does not walk the swamp 2x2 to plains, ' + JSON.stringify(reform));
    }
    const names = ['A0', 'A1', 'A2', 'A3'];
    let yanked = false;
    for (let i = 0; i < names.length; i++) {
        const step = planned.intents[names[i]];
        const dir = step && step.dir || 0;
        if (!dir) continue;
        const nx = members[i].x + [0, 0, 1, 1, 1, 0, -1, -1, -1][dir];
        const ny = members[i].y + [0, -1, -1, 0, 1, 1, 1, 0, -1][dir];
        if (!isSwamp(swampCost, nx, ny) && isSwamp(swampCost, members[i].x, members[i].y)) yanked = true;
    }
    assert.ok(!yanked, 'dest engage does not yank the swamp square onto plains, '
        + JSON.stringify(planned.intents));
}

console.log('squad-anchor-validity-harness: PASS');
