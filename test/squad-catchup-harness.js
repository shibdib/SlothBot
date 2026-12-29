/*
 * Catch-up after a square step that landed short (squadEngine.catchUpSquare).
 * Rule: catch-up never moves the square's front. Bodies on the front row
 * hold; each lane closes up behind its own lead; nobody steps onto an edge.
 * Dojo SB-24 #271 quad-boost-formup s8: the west column of an align step at
 * the W0N1 north door was held by a parked hauler, and the old rule moved
 * the east front body off y=1 onto the exit (crossing unsquared, door-align).
 * Run: node test/squad-catchup-harness.js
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
        creeps: {},
        map: {getRoomTerrain: function () { return {get: function () { return 0; }}; }},
    };
}

function bodies(list, room) {
    return list.map(function (p) { return {name: p[0], x: p[1], y: p[2], room: room || 'W0N1', fatigue: 0}; });
}

function run(list, dir) {
    boot();
    const members = bodies(list);
    const intents = Object.create(null);
    const res = engine.catchUpSquare(intents, members, dir, null);
    const land = Object.create(null);
    for (const m of members) {
        const it = intents[m.name] || {};
        const d = it.dir || 0;
        land[m.name] = {x: m.x + (d ? DX[d] : 0), y: m.y + (d ? DY[d] : 0), dir: d, reason: it.reason};
    }
    return {res: res, intents: intents, land: land, members: members};
}

function noEdge(r, label) {
    for (const n of Object.keys(r.land)) {
        const p = r.land[n];
        const onEdge = p.x === 0 || p.y === 0 || p.x === 49 || p.y === 49;
        assert(!(onEdge && p.dir), label + ': ' + n + ' catch-up step lands on edge ' + p.x + ',' + p.y);
    }
}

function square(r, label) {
    const pts = Object.keys(r.land).map(function (n) { return r.land[n]; });
    const xs = pts.map(function (p) { return p.x; });
    const ys = pts.map(function (p) { return p.y; });
    const keys = new Set(pts.map(function (p) { return p.x + ',' + p.y; }));
    const ok = keys.size === 4 && Math.max.apply(null, xs) - Math.min.apply(null, xs) === 1
        && Math.max.apply(null, ys) - Math.min.apply(null, ys) === 1;
    assert(ok, label + ': not a 2x2 after catch-up (' + pts.map(function (p) { return p.x + ',' + p.y; }).join(' ') + ')');
}

// 1. #271 s8 at the north door: east column at y=1/2, west column one row back.
{
    const r = run([['A', 27, 1], ['B', 27, 2], ['C', 26, 2], ['D', 26, 3]], 1);
    assert(r.res === '', 's8: catch-up should not re-form');
    assert(!r.land.A.dir, 's8: east front body on y=1 must hold (was vacate onto the exit)');
    assert(!r.land.B.dir, 's8: east back body is already in place and must hold');
    assert(r.land.C.dir === 1, 's8: west front body closes up to y=1');
    assert(r.land.D.dir === 1, 's8: west back body closes up to y=2');
    assert(r.land.C.reason === 'vacate', 's8: west front vacates the tile its mate needs');
    noEdge(r, 's8');
    square(r, 's8');
}

// 2. Same column lag in open ground (no exit involved): same answer.
{
    const r = run([['A', 31, 10], ['B', 31, 11], ['C', 30, 11], ['D', 30, 12]], 1);
    assert(!r.land.A.dir && !r.land.B.dir, 'open column lag: leading column holds');
    assert(r.land.C.dir === 1 && r.land.D.dir === 1, 'open column lag: lagging column steps up');
    square(r, 'open column lag');
}

// 3. Classic three-completed, one-behind: only the straggler moves.
{
    const r = run([['A', 27, 1], ['B', 27, 2], ['C', 26, 1], ['D', 26, 3]], 1);
    assert(!r.land.A.dir && !r.land.B.dir && !r.land.C.dir, '3+1: the three in place hold');
    assert(r.land.D.dir === 1 && r.land.D.reason === 'catchup', '3+1: straggler steps up');
    noEdge(r, '3+1');
    square(r, '3+1');
}

// 4. Moving south (dir 5) toward y=49, west column lagging.
{
    const r = run([['A', 20, 48], ['B', 20, 47], ['C', 21, 47], ['D', 21, 46]], 5);
    assert(!r.land.A.dir && !r.land.B.dir, 'south door: leading column holds at the door');
    assert(r.land.C.dir === 5 && r.land.D.dir === 5, 'south door: lagging column steps up');
    noEdge(r, 'south door');
    square(r, 'south door');
}

// 5. East (dir 3), one body behind.
{
    const r = run([['A', 48, 10], ['B', 48, 11], ['C', 47, 10], ['D', 46, 11]], 3);
    assert(!r.land.A.dir && !r.land.B.dir && !r.land.C.dir, 'east door: in-place bodies hold');
    assert(r.land.D.dir === 3, 'east door: straggler steps up');
    noEdge(r, 'east door');
    square(r, 'east door');
}

// 6. Diagonal NE step where one body did not move.
{
    const r = run([['A', 31, 9], ['B', 32, 9], ['C', 32, 10], ['D', 30, 11]], 2);
    assert(!r.land.A.dir && !r.land.B.dir && !r.land.C.dir, 'diagonal: bodies that stepped hold');
    assert(r.land.D.dir === 2, 'diagonal: the body left behind takes the step');
    square(r, 'diagonal');
}

// 7. Front is on y=1 and no body is ever sent onto y=0, whatever the skew.
{
    const shapes = [
        [['A', 27, 1], ['B', 27, 3], ['C', 26, 2], ['D', 26, 3]],
        [['A', 27, 1], ['B', 26, 2], ['C', 26, 3], ['D', 27, 3]],
        [['A', 26, 1], ['B', 26, 2], ['C', 27, 2], ['D', 27, 3]],
    ];
    for (let i = 0; i < shapes.length; i++) {
        const r = run(shapes[i], 1);
        noEdge(r, 'door shape ' + i);
        for (const n of Object.keys(r.land)) {
            if (r.land[n].dir) assert(r.land[n].y >= 1, 'door shape ' + i + ': ' + n + ' passes the front row');
        }
    }
}

// 8. A square with no stepDir is left alone.
{
    boot();
    const intents = Object.create(null);
    assert(engine.catchUpSquare(intents, bodies([['A', 27, 1], ['B', 27, 2], ['C', 26, 2], ['D', 26, 3]]), 0, null) === ''
        && Object.keys(intents).length === 0, 'no stepDir: no intents');
}

// 9. Skewed diagonal where nobody can step (dojo 266da681 formup s9, dir 8):
// the body behind would land on a mate already at the front. Re-form instead
// of holding 'square-broken' on the same stepDir forever.
{
    const r = run([['A', 33, 4], ['B', 32, 2], ['C', 32, 3], ['D', 31, 3]], 8);
    assert(r.res === 'reform', 'stuck diagonal: catch-up asks for a re-form (got ' + JSON.stringify(r.res) + ')');
    for (const n of Object.keys(r.land)) {
        assert(!r.land[n].dir, 'stuck diagonal: ' + n + ' holds this tick');
        assert(r.intents[n] && r.intents[n].reason === 'reform', 'stuck diagonal: ' + n + ' hold reason is reform');
    }
}

// 10. Hold/catchup swap: dojo a97e0264 0-def. Rear body at 26,46 must not
// catch-up NE onto 27,45 occupied by a holder, or north onto spawn 26,45.
{
    boot();
    const members = [
        {name: 'lsq8575', x: 25, y: 45, room: 'W0N4', fatigue: 0},
        {name: 'lsq8904', x: 27, y: 45, room: 'W0N4', fatigue: 0},
        {name: 'lsq8971', x: 26, y: 46, room: 'W0N4', fatigue: 0},
        {name: 'lsq8320', x: 28, y: 45, room: 'W0N4', fatigue: 0},
    ];
    const costAt = function (x, y) { return (x === 26 && y === 45) ? engine.BLOCKED : engine.PLAIN; };
    const intents = Object.create(null);
    const res = engine.catchUpSquare(intents, members, 2, costAt);
    const it = intents.lsq8971 || {};
    const d = it.dir || 0;
    const nx = 26 + (d ? DX[d] : 0);
    const ny = 46 + (d ? DY[d] : 0);
    assert(!(nx === 27 && ny === 45), 'hold/catchup: rear body does not land on holder at 27,45');
    assert(!(nx === 26 && ny === 45), 'hold/catchup: rear body does not land on spawn 26,45');
    assert(res === 'reform' || !d, 'hold/catchup: reform or hold, res=' + res + ' dir=' + d);
}

if (failed) {
    console.error('squad catch-up harness: ' + failed + ' failure(s)');
    process.exit(1);
}
console.log('squad catch-up harness ok');
