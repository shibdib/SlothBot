/*
 * Dojo SB-24: the W0N2 north exit shape (exit x=25,26; 27,0 is wall; swamp
 * approach). The 2x2 lines its front columns up with the two open exit tiles,
 * one tile back, and a body that rolled into the next room is not latched
 * back over the exit it came in on.
 * Run: node test/narrow-door-harness.js
 */
'use strict';
const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));

let failed = 0;
function assert(cond, msg) { if (!cond) { failed++; console.error('FAIL ' + msg); } }

function w0n2North() {
    return engine.openCost(function (x, y) {
        if (y === 0) return (x === 25 || x === 26) ? 'plain' : 'wall';
        if (y >= 1 && y <= 6 && x >= 23 && x <= 28) return 'swamp';
        return 'plain';
    });
}

function testDoorColumns() {
    const cost = w0n2North();
    for (const prefer of [26.5, 27, 30, 20]) {
        const portal = engine.findPortal(cost, 1, prefer, null, null, null);
        assert(portal && portal.along === 25, 'prefer ' + prefer + ': lane is the 25,26 pair, got ' + JSON.stringify(portal));
        assert(portal && portal.width === 2, 'the door is two tiles wide');
    }
    // A saved lane that runs onto the wall at 27,0 is not kept.
    const saved = engine.findPortal(cost, 1, 27, null, 26, null);
    assert(saved && saved.along === 25, 'a saved 26,27 lane is dropped for 25,26, got ' + JSON.stringify(saved));
    const run = engine.doorRun(cost, 1, 25);
    assert(run.length === 2 && run[0].x === 25 && run[1].x === 26, 'door run is x=25..26');
    const slots = engine.stagingSlots(run, 1, 25).map((t) => t.x + ',' + t.y).sort();
    assert(JSON.stringify(slots) === JSON.stringify(['25,1', '25,2', '26,1', '26,2']), 'staging 2x2 sits one tile back on the door columns, got ' + slots);
    for (const s of slots) {
        const [x] = s.split(',').map(Number);
        assert(x !== 27, 'no staging slot in the walled column 27');
    }
}

function testNoLatchBack() {
    // Lead body rolled into W0N3 on its south edge; the rest are still in W0N2.
    const members = [
        {name: 'a', room: 'W0N3', x: 25, y: 49, fatigue: 0},
        {name: 'b', room: 'W0N2', x: 26, y: 1, fatigue: 0},
        {name: 'c', room: 'W0N2', x: 25, y: 2, fatigue: 400},
        {name: 'd', room: 'W0N2', x: 26, y: 2, fatigue: 0},
    ];
    const intents = {a: {dir: 1, source: 'pack'}, b: {dir: 1, source: 'pack'}, c: {dir: 0, source: 'hold'}, d: {dir: 0, source: 'hold'}};
    engine.guardCombatExit(intents, members, 'W0N4', 'W0N3', 5);
    assert(intents.a.dir === 1, 'a body on the safe room arrival edge keeps stepping inland, got ' + JSON.stringify(intents.a));
    // A lone body about to step onto the combat-facing exit is still latched.
    const lone = [
        {name: 'a', room: 'W0N3', x: 25, y: 1, fatigue: 0},
        {name: 'b', room: 'W0N3', x: 26, y: 3, fatigue: 0},
        {name: 'c', room: 'W0N3', x: 25, y: 4, fatigue: 0},
        {name: 'd', room: 'W0N3', x: 26, y: 4, fatigue: 0},
    ];
    const li = {a: {dir: 1, source: 'pack'}, b: {dir: 0}, c: {dir: 0}, d: {dir: 0}};
    engine.guardCombatExit(li, lone, 'W0N4', 'W0N3', 5);
    assert(li.a.dir !== 1, 'a lone step onto the combat exit is still latched, got ' + JSON.stringify(li.a));
}

testDoorColumns();
testNoLatchBack();
if (failed) { console.error('narrow-door-harness: ' + failed + ' failure(s)'); process.exit(1); }
console.log('narrow-door-harness: PASS');
