/*
 * Dojo SB-24 r15/r16 move-stuck (default/s1/s5/s9): finished boosted bodies
 * parked on the Chebyshev-2 lab wait ring (34,29 / 35,28 / 36,28) for 300+
 * ticks and pinned later bodies. Yielding an open claim was not enough;
 * a finished body on that ring has to walk off it.
 * Run: node test/lab-ring-park-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

// The bot requires its modules by flat name ('module.reactionPlan'); resolve
// those the way the other harnesses do so boostClaim loads under plain node.
const ROOT = path.resolve(__dirname, '..');
const DIRS = ['default', 'default/modules', 'default/misc', 'default/roles', 'default/prototypes'];
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));
const claims = require(path.join(__dirname, '../default/modules/module.boostClaim.js'));

let failed = 0;
function assert(cond, msg) { if (!cond) { failed++; console.error('FAIL ' + msg); } }

// Dojo home W0N1: six labs at x=36..37, y=30..32.
const labs = [
    {x: 36, y: 30}, {x: 37, y: 30},
    {x: 36, y: 31}, {x: 37, y: 31},
    {x: 36, y: 32}, {x: 37, y: 32},
];

function minLabRange(pos) {
    let min = 99;
    for (let i = 0; i < labs.length; i++) {
        const d = Math.max(Math.abs(labs[i].x - pos.x), Math.abs(labs[i].y - pos.y));
        if (d < min) min = d;
    }
    return min;
}

// r15/r16 parked tiles from the evidence pack.
const parked = [
    {name: 's1 lsq8816', x: 34, y: 29},
    {name: 's1 lsq8460', x: 34, y: 30},
    {name: 'default lsq8350', x: 35, y: 28},
    {name: 'default/s9 lsq8312', x: 36, y: 28},
];

assert(shape.boostParkRange(false) === 2, 'the wait pad is Chebyshev 2');
assert(shape.boostClearRange() === 3, 'finished bodies wait at Chebyshev 3+');

for (let i = 0; i < parked.length; i++) {
    const p = parked[i];
    const range = minLabRange(p);
    assert(shape.onBoostPad(range) === true,
        p.name + ' at ' + p.x + ',' + p.y + ' is on the wait ring (range ' + range + ')');
    assert(claims.shouldVacatePad({done: true, range: range, mateNeeds: true}) === true,
        p.name + ' vacates once boosted while a mate still needs a stand');
    assert(claims.shouldVacatePad({done: true, range: range, incoming: true}) === true,
        p.name + ' vacates while later wave bodies are still spawning');
    assert(claims.shouldVacatePad({done: false, range: range, mateNeeds: true}) === false,
        p.name + ' keeps the ring while it still owes a boost');
    const step = shape.labClearTile(p, labs, function () { return false; });
    assert(step, p.name + ' has a clear tile off the ring');
    assert(minLabRange(step) >= shape.boostClearRange(),
        p.name + ' steps to ' + step.x + ',' + step.y + ' off the ring, got range ' + minLabRange(step));
    assert(Math.max(Math.abs(step.x - p.x), Math.abs(step.y - p.y)) === 1,
        p.name + ' leaves in one step, got ' + JSON.stringify(step));
}

assert(claims.shouldVacatePad({done: true, range: 1, mateNeeds: true}) === true,
    'an adjacent stand still vacates');
assert(claims.shouldVacatePad({done: true, adjacent: true, mateNeeds: true}) === true,
    'legacy adjacent view still vacates');
assert(claims.shouldVacatePad({done: true, adjacent: false, mateNeeds: true}) === false,
    'legacy off-pad view does not vacate');
assert(shape.onBoostPad(3) === false && claims.shouldVacatePad({
    done: true, range: 3, mateNeeds: true,
}) === false, 'already off the ring, no extra walk');

assert(shape.dojoFault({
    kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false,
    streak: 3, labWait: true,
}) === '', 'a body still boosting may hold');
assert(shape.dojoFault({
    kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false,
    streak: 3, labWait: true, boostOpen: false,
}) === 'move-stuck', 'a finished body holding the ring is a stall');
assert(shape.dojoFault({
    kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false,
    streak: 3, hold: true, boostOpen: false,
}) === 'move-stuck', 'a finished hold on the ring is a stall');

const proto = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creep.js'), 'utf8');
assert(/labClearTile\(/.test(proto), 'stepOffBoostLab parks via labClearTile');
assert(/boostParkRange\(false\)/.test(proto), 'leaveBoostPad uses the wait-pad range, not only adjacent');

const role = fs.readFileSync(path.join(__dirname, '../default/roles/role.longbowSquad.js'), 'utf8');
const vacate = role.slice(role.indexOf('vacateBoostPad(creep)'), role.indexOf('bindWaveHere('));
assert(vacate.indexOf('boostsPending') >= 0, 'vacateBoostPad treats a finished claim as done, not boostAttempt alone');
assert(vacate.indexOf('closeFinishedBoostClaim') >= 0,
    'vacateBoostPad drops leftover boosts.labs when boostsPending is already false');
assert(vacate.indexOf('boostParkRange(false)') >= 0, 'vacateBoostPad scans the wait ring, not only range 1');
assert(vacate.indexOf('incoming') >= 0, 'vacateBoostPad leaves while later bodies are still spawning');
assert(/boostOpen: require\('siegeSquad'\)\.boostsPending/.test(role),
    'move-stuck samples whether the boost claim is still open');
assert(/labWait && require\('siegeSquad'\)\.boostsPending/.test(role),
    'a leftover labWait on a finished body still counts toward a stuck streak');

if (failed) { console.error(failed + ' failure(s)'); process.exit(1); }
console.log('lab-ring-park-harness: OK');
