'use strict';

const h = require('../default/modules/spawning/opSourceHysteresis.js');

let failed = 0;
function check(name, actual, expected) {
    if (actual !== expected) {
        failed++;
        console.log(`FAIL ${name}: expected ${expected}, got ${actual}`);
    }
}

const cur = {key: 'E43S23', stickyScore: 10, distance: 6};
const cand = (stickyScore, distance, key = 'E39S16') => ({key, stickyScore, distance});

check('hold at assignedAt+1499', h.betterSourceHoldReady(1000, 2499), false);
check('hold at assignedAt+1500', h.betterSourceHoldReady(1000, 2500), true);
check('10% dip, 1 hop does not steal', h.isMeaningfullyBetterSource(cur, cand(9, 5)), false);
check('15% dip does not steal', h.isMeaningfullyBetterSource(cur, cand(8.5, 5)), false);
check('20% dip steals', h.isMeaningfullyBetterSource(cur, cand(8, 5)), true);
check('2-hop win steals', h.isMeaningfullyBetterSource(cur, cand(9.5, 4)), true);
check('same key does not steal', h.isMeaningfullyBetterSource(cur, cand(8, 5, 'E43S23')), false);
check('missing current does not steal', h.isMeaningfullyBetterSource(null, cand(8, 5)), false);
check('tie does not steal', h.isMeaningfullyBetterSource(cur, cand(10, 6)), false);

if (failed) {
    process.exit(1);
}
console.log('ok');
