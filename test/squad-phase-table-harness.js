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
assert.ok(door.phase === 'exit-cross' || door.phase === 'reform',
    'held transit on the dest edge is enter, got ' + door.phase);
assert.notStrictEqual(door.phase, 'engage', 'held transit does not engage on the dest edge');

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

console.log('squad-phase-table-harness: PASS');
