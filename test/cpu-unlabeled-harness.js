'use strict';

const cp = require('../default/modules/cpuPhases.js');

let failed = 0;
function check(name, actual, expected) {
    if (actual !== expected) {
        failed++;
        console.log(`FAIL ${name}: expected ${expected}, got ${actual}`);
    }
}

// unlabeled: sub-labels (with ':') are already inside their parent
check('unlabeled basic', cp.unlabeled({creeps: 200, planner: 4, 'planner:hub': 1.8, labs: 18}, 300), 78);
check('unlabeled null avg', cp.unlabeled({a: 1}, null), null);
check('unlabeled zero avg', cp.unlabeled({a: 1}, 0), null);
check('unlabeled NaN avg', cp.unlabeled({a: 1}, NaN), null);
check('unlabeled empty', cp.unlabeled({}, 10), 10);
check('unlabeled missing map', cp.unlabeled(undefined, 10), 10);

// topKeysBySize: largest JSON first
const top = cp.topKeysBySize({a: {x: 'long string here'}, b: 1, c: 'xx'}, 2);
check('top length', top.length, 2);
check('top first', top[0] && top[0][0], 'a');
check('top second', top[1] && top[1][0], 'c');
check('top first size', top[0] && top[0][1], JSON.stringify({x: 'long string here'}).length);

// undefined -> 0, circular -> -1
const circ = {};
circ.self = circ;
const odd = cp.topKeysBySize({u: undefined, bad: circ, ok: 'abc'}, 3);
check('odd first', odd[0][0], 'ok');
check('odd undefined size', odd[1][1], 0);
check('odd circular size', odd[2][1], -1);
check('top empty', cp.topKeysBySize(null, 3).length, 0);

if (failed) {
    process.exit(1);
}
console.log('ok');
