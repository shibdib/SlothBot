'use strict';
// Slice 5: one phase table. run() does not force transit, slip, or
// pullback-vs-exit-cross after plan. Held transit is travel/enter until
// release — not a fourth machine, and not a local depth re-check.
// Pullback on the dest edge stays retreat. Run:
// node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/squad-phase-table-harness.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));

const src = fs.readFileSync(path.join(__dirname, '../default/modules/squadEngine.js'), 'utf8');

assert.ok(src.indexOf('function transitHeld') >= 0, 'the controller reads one transit boolean');
assert.ok(src.indexOf('function applyEngageOption') >= 0, 'slip/kite are an engage option');
assert.ok(src.indexOf('slidingEdge') < 0, 'run() dest-edge inland rewrite is gone');
assert.ok(src.indexOf("order === 'pullback' && decided.phase === 'exit-cross'") < 0,
    'run() does not force pullback over exit-cross after plan');
assert.ok(!/decided\.phase === 'engage' && role\.engageKiteDir/.test(src),
    'run() does not rewrite intents with engageKiteDir after plan');

const transitRow = src.slice(src.indexOf('if (f.transit)'), src.indexOf('const changed = next !== prev'));
assert.ok(transitRow.indexOf('edgeDepth') < 0, 'the transit row does not re-check depth');
assert.ok(transitRow.indexOf('isSquare') < 0, 'the transit row does not re-check the square');

const heldFn = src.slice(src.indexOf('function transitHeld'), src.indexOf('function applyEngageOption'));
assert.ok(heldFn.indexOf('.held') >= 0, 'transitHeld reads transitState().held');
assert.ok(heldFn.indexOf('edgeDepth') < 0, 'transitHeld does not measure depth');
assert.ok(heldFn.indexOf('isSquare') < 0, 'transitHeld does not measure the square');

engine.resetHeap();
const destQuad = [
    {name: 'A0', x: 24, y: 20, room: 'W0N4', leader: true},
    {name: 'A1', x: 25, y: 20, room: 'W0N4'},
    {name: 'A2', x: 24, y: 21, room: 'W0N4'},
    {name: 'A3', x: 25, y: 21, room: 'W0N4'},
];
assert.strictEqual(engine.transitHeld(destQuad, 'W0N4'), false,
    'missing siegeLowTower is not a held transit');

const base = {
    committed: true, inDest: true, square: true, onEdge: false, split: false,
    nearExit: false, squareTicks: 4, edgeDepth: 1, latch: false, retreating: false,
};
const open = engine.stepPhase(
    {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
    Object.assign({}, base, {edgeDepth: 10}),
    10
);
assert.strictEqual(open.phase, 'engage', 'without transit a formed dest square engages, got ' + open.phase);

const shallow = engine.stepPhase(
    {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
    Object.assign({}, base, {transit: true, edgeDepth: 1}),
    10
);
const deep = engine.stepPhase(
    {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
    Object.assign({}, base, {transit: true, edgeDepth: 10}),
    10
);
assert.strictEqual(shallow.phase, deep.phase,
    'held transit does not flip with local depth, ' + shallow.phase + ' vs ' + deep.phase);
assert.ok(shallow.phase !== 'engage' && shallow.phase !== 'retreat' && shallow.phase !== 'regroup',
    'held transit is travel/enter, not engage/retreat, got ' + shallow.phase);
assert.strictEqual(shallow.phase, 'travel', 'inland held transit stays travel, got ' + shallow.phase);
assert.strictEqual(shallow.why, 'transit', 'held transit why is transit, got ' + shallow.why);

const door = engine.stepPhase(
    {phase: 'engage', since: 1, shape: 'pack', why: 'in-dest'},
    Object.assign({}, base, {transit: true, onEdge: true, edgeDepth: 0, square: true}),
    11
);
assert.strictEqual(door.phase, 'exit-cross',
    'held transit on the dest edge is enter, got ' + door.phase);
assert.notStrictEqual(door.phase, 'engage', 'held transit does not engage on the dest edge');
assert.notStrictEqual(door.phase, 'reform', 'held transit on the dest edge is not dest reform');

assert.strictEqual(engine.choosePhase({inDest: true, transit: true}), 'enter',
    'choosePhase uses the same table: held transit is enter');
assert.strictEqual(engine.choosePhase({inDest: true, transit: true, damageOverHeal: true}), 'enter',
    'pullback does not mint a fourth machine while transit is held');
assert.strictEqual(engine.choosePhase({inDest: true}), 'engage',
    'choosePhase without transit still engages in dest');

const inland = engine.plan({
    members: destQuad,
    time: 20,
    sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
    committed: true,
    dest: 'W0N4',
    goalRoom: 'W0N4',
    goal: {x: 24, y: 20, range: 3},
    costAt: engine.openCost(null),
    facing: 0,
    transit: true,
});
assert.notStrictEqual(inland.phase, 'engage',
    'plan() does not engage while transit is held, got ' + inland.phase);
assert.ok(inland.phase === 'travel' || inland.phase === 'exit-cross' || inland.phase === 'reform',
    'plan() held transit is travel/enter, got ' + inland.phase);

const edge = [
    {name: 'A0', x: 24, y: 48, room: 'W0N4', leader: true},
    {name: 'A1', x: 25, y: 48, room: 'W0N4'},
    {name: 'A2', x: 24, y: 49, room: 'W0N4'},
    {name: 'A3', x: 25, y: 49, room: 'W0N4'},
];
const pulled = engine.plan({
    members: edge,
    time: 30,
    sq: {
        phase: 'engage', since: 1, shape: 'pack', why: 'in-dest',
        cross: {dir: 5, along: 24, from: 'W0N4', to: 'W0N3'},
    },
    committed: true,
    dest: 'W0N4',
    goalRoom: 'W0N4',
    goal: {x: 24, y: 40, range: 3},
    costAt: engine.openCost(null),
    facing: 0,
    intent: 'pullback',
    pullback: {towers: [], threats: [], heal: 40, mustStep: false},
});
assert.strictEqual(pulled.phase, 'retreat',
    'pullback on the dest edge is retreat, not exit-cross, got ' + pulled.phase);
assert.notStrictEqual(pulled.why, 'retreat-exit',
    'pullback why is not a retreat exit, got ' + pulled.why);
assert.ok(!engine.intentDisagrees('pullback', pulled.phase, pulled.why, 0),
    'pullback and the table agree, phase ' + pulled.phase + ' why ' + pulled.why);

// Split dest: leader in dest, rear on the source exit. Dest reform used
// to steal this from door-hold, then lockFormedSquare held dest y=49
// and Screeps bounced the pair back to W0N3 y=0 (stage4 oscillate).
const splitFacts = {
    committed: true, inDest: true, square: false, onEdge: true, split: true,
    anyInsideDest: true, anyOutsideDest: true, nearExit: true,
    squareTicks: 0, edgeDepth: 0, latch: false, retreating: false,
};
['travel', 'exit-cross', 'engage', 'reform'].forEach(function (from) {
    const row = engine.stepPhase(
        {phase: from, since: 1, shape: 'pack', why: 'route'},
        splitFacts,
        1008
    );
    assert.strictEqual(row.phase, 'exit-cross',
        'split dest from ' + from + ' is enter, got ' + row.phase + ' ' + row.why);
    assert.strictEqual(row.why, 'door-hold',
        'split dest why is door-hold, got ' + row.why + ' from ' + from);
});
const destEdgeFacts = Object.assign({}, base, {onEdge: true, edgeDepth: 0, square: true});
const destEdge = engine.stepPhase(
    {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
    destEdgeFacts,
    12
);
assert.strictEqual(destEdge.phase, 'exit-cross',
    'dest y=49 2×2 is still enter, got ' + destEdge.phase + ' ' + destEdge.why);
const destInland = engine.stepPhase(
    {phase: 'travel', since: 1, shape: 'pack', why: 'route'},
    Object.assign({}, base, {onEdge: false, edgeDepth: 3, square: true}),
    13
);
assert.strictEqual(destInland.phase, 'engage',
    'formed dest 46-47 still engages, got ' + destInland.phase);

const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
function cloneMembers(members) {
    return members.map(function (m) {
        const out = {name: m.name, x: m.x, y: m.y, room: m.room};
        if (m.leader) out.leader = true;
        return out;
    });
}
function landing(m, intent) {
    const dir = intent && intent.dir || 0;
    return {x: m.x + (dir ? DX[dir] : 0), y: m.y + (dir ? DY[dir] : 0)};
}
function applyStep(members, intents) {
    for (let i = 0; i < members.length; i++) {
        const at = landing(members[i], intents[members[i].name]);
        if (at.x < 0 || at.y < 0 || at.x > 49 || at.y > 49) continue;
        members[i].x = at.x;
        members[i].y = at.y;
    }
}
function applyScreepsTransfer(members) {
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m.room === 'W0N4' && m.y >= 49) {
            m.room = 'W0N3';
            m.y = 0;
        } else if (m.room === 'W0N3' && m.y <= 0) {
            m.room = 'W0N4';
            m.y = 49;
        }
    }
}
function snapshot(members) {
    return members.map(function (m) {
        return m.name + '@' + m.room + ':' + m.x + ',' + m.y;
    }).join(' ');
}

const split = [
    {name: 'F0', x: 25, y: 48, room: 'W0N4', leader: true},
    {name: 'F1', x: 26, y: 48, room: 'W0N4'},
    {name: 'R0', x: 26, y: 0, room: 'W0N3'},
    {name: 'R1', x: 25, y: 0, room: 'W0N3'},
];
function planSplit(members, time, sq, extra) {
    return engine.plan(Object.assign({
        members: members,
        time: time,
        sq: sq,
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        colony: 'W0N1',
        goal: {x: 24, y: 40, range: 3},
        costAt: engine.openCost(null),
        facing: 0,
    }, extra || {}));
}
[false, true].forEach(function (heldTransit) {
    const group = cloneMembers(split);
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    let sawDest = false;
    for (let t = 0; t < 8; t++) {
        const planned = planSplit(group, 1010 + t, sq, heldTransit ? {transit: true} : {});
        sq = planned.sq;
        const tag = (heldTransit ? 'transit ' : '') + 't' + t;
        const stillSplit = group.some(function (m) { return m.room !== 'W0N4'; })
            && group.some(function (m) { return m.room === 'W0N4'; });
        const destEdge = group.some(function (m) {
            return m.room === 'W0N4' && (m.y === 0 || m.y === 49);
        });
        if (stillSplit || destEdge) {
            assert.strictEqual(planned.phase, 'exit-cross',
                tag + ' split/dest-edge is enter, got ' + planned.phase
                + ' ' + planned.why + ' ' + snapshot(group));
        }
        for (let i = 0; i < group.length; i++) {
            const m = group[i];
            const step = planned.intents[m.name];
            const dir = step && step.dir || 0;
            const at = landing(m, step);
            if (m.room === 'W0N3' && m.y === 0) {
                assert.notStrictEqual(dir, 5,
                    tag + ' ' + m.name + ' must not step south off the dest door, '
                    + JSON.stringify(step));
            }
            if (m.room === 'W0N4' && m.y === 49) {
                assert.ok(dir === 1 && at.y < 49,
                    tag + ' ' + m.name + ' dest y=49 must roll inland, not hold, '
                    + JSON.stringify(step));
            }
        }
        applyStep(group, planned.intents);
        applyScreepsTransfer(group);
        if (group.every(function (m) { return m.room === 'W0N4'; })) sawDest = true;
    }
    assert.ok(sawDest, (heldTransit ? 'transit ' : '') + 'rear pair enters dest, ' + snapshot(group));
    assert.ok(group.every(function (m) { return m.room === 'W0N4'; }),
        (heldTransit ? 'transit ' : '') + 'nobody bounced back to W0N3, ' + snapshot(group));
    assert.ok(group.every(function (m) { return m.y < 49; }),
        (heldTransit ? 'transit ' : '') + 'dest y=49 did not re-hold, ' + snapshot(group));
});

console.log('squad-phase-table-harness: PASS');
