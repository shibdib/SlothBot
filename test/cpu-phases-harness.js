'use strict';

const cp = require('../default/modules/cpuPhases.js');

let failed = 0;
function check(name, actual, expected) {
    if (actual !== expected) {
        failed++;
        console.log(`FAIL ${name}: expected ${expected}, got ${actual}`);
    }
}

// (a) full list: start, tools, world, state, colony/colonies (spent), military
const skip = {end: 1, colony: 1, colonies: 1};
const rename = {start: 'init', world: 'toolsRun'};
const phasesA = [
    {name: 'start', cpu: 2},
    {name: 'tools', cpu: 5},
    {name: 'world', cpu: 9},
    {name: 'state', cpu: 20},
    {name: 'colony', cpu: 30, spent: 6},
    {name: 'colonies', cpu: 40, spent: 3},
    {name: 'military', cpu: 45},
];
const a = cp.phaseDeltas(phasesA, 50, skip, rename);
check('a init', a.deltas.init, 2);
check('a tools', a.deltas.tools, 3);
check('a toolsRun', a.deltas.toolsRun, 4);
check('a state', a.deltas.state, 11);
check('a military', a.deltas.military, 5);
check('a tail', a.deltas.tail, 5);
check('a colonyWall', a.colonyWall, 20);
check('a no colony key', 'colony' in a.deltas, false);
check('a no colonies key', 'colonies' in a.deltas, false);
check('a no start key', 'start' in a.deltas, false);

// (b) shifted list: first entry is not 'start', so it is not billed
const b = cp.phaseDeltas([{name: 'tools', cpu: 100}, {name: 'state', cpu: 104}], undefined, {}, {});
check('b no tools key', 'tools' in b.deltas, false);
check('b state', b.deltas.state, 4);
check('b colonyWall', b.colonyWall, null);

// (c) empty / missing phases
const c1 = cp.phaseDeltas(undefined, 50, skip, rename);
const c2 = cp.phaseDeltas([], 50, skip, rename);
check('c1 deltas', Object.keys(c1.deltas).length, 0);
check('c1 colonyWall', c1.colonyWall, null);
check('c2 deltas', Object.keys(c2.deltas).length, 0);
check('c2 colonyWall', c2.colonyWall, null);

// (d) nowCpu undefined -> no tail
const d = cp.phaseDeltas([{name: 'start', cpu: 1}, {name: 'state', cpu: 3}], undefined, {}, {});
check('d no tail', 'tail' in d.deltas, false);
check('d state', d.deltas.state, 2);

if (failed) {
    process.exit(1);
}
console.log('ok');
