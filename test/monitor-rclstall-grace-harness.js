// Regression: rclStall must be a sustained-progress condition, not a single-sample one.
// A few flat samples during body turnover must not report rclStall at all; STALL_GRACE
// consecutive flat samples report it as hard; progress or an RCL change resets the streak.
const path = require('path');

global.Memory = {};
const mon = require(path.join('..', 'default', 'modules', 'module.monitor.js'));

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const GRACE = mon.STALL_GRACE;

function sample(name, rcl, progress) {
    const prev = mon.prevOf(name);
    const delta = mon.progressDelta(rcl, progress, prev);
    const row = {
        name: name,
        rcl: rcl,
        progress: progress,
        saw: true,
        d: delta.d,
        hadPrev: delta.had,
        stallStreak: delta.streak,
        h: 0,
        need: 0,
        energyState: 2,
        en: 50000,
        ea: 100,
        roles: {upgrader: 1},
        lastSp: 10,
        q: 0,
        rampKnown: false,
        cpu: null,
        miss: null,
    };
    const why = mon.roomWhy(row, 0);
    mon.rememberProgress([row]);
    return {row: row, why: why};
}

function hasStall(res) {
    return res.why.why.indexOf('rclStall') >= 0;
}

assert(typeof GRACE === 'number' && GRACE > 1, 'STALL_GRACE exported');

// First sample has no history: never a stall.
let r = sample('E43S9', 6, 1000);
assert(!r.row.hadPrev && !hasStall(r), 'first sample is not a stall');

// Fewer than GRACE flat samples: rclStall not reported at any severity.
for (let i = 1; i < GRACE; i++) {
    r = sample('E43S9', 6, 1000);
    assert(r.row.stallStreak === i, 'streak counts flat sample ' + i + ', got ' + r.row.stallStreak);
    assert(!hasStall(r), 'flat sample ' + i + ' must not report rclStall');
    assert(r.why.s === 0, 'flat sample ' + i + ' leaves room healthy, s=' + r.why.s);
}

// The GRACE-th consecutive flat sample is hard.
r = sample('E43S9', 6, 1000);
assert(r.row.stallStreak === GRACE, 'streak reaches GRACE');
assert(hasStall(r) && r.why.s === 2, 'GRACE-th flat sample is hard rclStall');

// Streak survives the [level, progress, streak] round trip.
assert(JSON.stringify(Memory._mon.E43S9) === JSON.stringify([6, 1000, GRACE]), 'stored triple ' + JSON.stringify(Memory._mon.E43S9));
assert(mon.prevOf('E43S9').s === GRACE, 'prevOf returns stored streak');

// Positive progress resets the streak and clears the flag.
r = sample('E43S9', 6, 1500);
assert(r.row.stallStreak === 0 && r.row.d === 500, 'progress resets streak');
assert(!hasStall(r), 'progress clears rclStall');

// Build up again, then an RCL change resets it.
for (let i = 0; i < GRACE - 1; i++) sample('E43S9', 6, 1500);
r = sample('E43S9', 7, 20);
assert(r.row.stallStreak === 0 && !hasStall(r), 'level change resets streak');

// Old two-element entry starts from 0.
Memory._mon.E1N1 = [6, 100];
assert(mon.prevOf('E1N1').s === 0, 'old entry streak starts at 0');
r = sample('E1N1', 6, 100);
assert(r.row.stallStreak === 1 && !hasStall(r), 'old entry first flat sample is streak 1, not hard');

// Old numeric entry also starts from 0.
Memory._mon.E2N2 = 100;
r = sample('E2N2', 6, 100);
assert(r.row.stallStreak === 1 && !hasStall(r), 'numeric entry first flat sample is streak 1');

// RCL 8 never stalls.
let top;
for (let i = 0; i <= GRACE + 1; i++) top = sample('E3N3', 8, 0);
assert(!hasStall(top), 'RCL 8 is never rclStall');

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('monitor-rclstall-grace-harness ok');
