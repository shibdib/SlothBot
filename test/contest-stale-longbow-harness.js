'use strict';
// Plain-Node harness: extracts contestStaleAction from role.longbow.js and checks
// the stale-contest decision table plus the order of the live check in destinationManagement.

const fs = require('fs');
const path = require('path');

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const file = path.join(__dirname, '..', 'default', 'roles', 'role.longbow.js');
const text = fs.readFileSync(file, 'utf8');

const BEGIN = '// BEGIN contestStaleAction';
const END = '// END contestStaleAction';
const b = text.indexOf(BEGIN);
const e = text.indexOf(END);
assert(b !== -1 && e !== -1 && e > b, 'contestStaleAction markers present');

let contestStaleAction = null;
if (b !== -1 && e > b) {
    const src = text.slice(b, e + END.length);
    contestStaleAction = new Function(src + '; return contestStaleAction;')();
}

if (contestStaleAction) {
    assert(contestStaleAction(true, 100, 500, 300) === 'clear', '(true,100,500,300) -> clear');
    assert(contestStaleAction(true, undefined, 500, 300) === 'clear', '(true,undefined,500,300) -> clear');
    assert(contestStaleAction(false, undefined, 500, 300) === 'start', '(false,undefined,500,300) -> start');
    assert(contestStaleAction(false, 300, 500, 300) === 'wait', '(false,300,500,300) -> wait');
    assert(contestStaleAction(false, 200, 500, 300) === 'retire', '(false,200,500,300) -> retire');
}

const liveCall = 'spawnState.contestDestLive(mem.colony, mem.destination)';
const combat = 'handleMilitaryCreep(false, false, false)';
const moveTail = 'findDefensivePosition()) this.creep.idleFor(5)';
const liveIdx = text.indexOf(liveCall);
const combatIdx = text.indexOf(combat);
const moveIdx = text.indexOf(moveTail);
assert(liveIdx !== -1, 'source contains ' + liveCall);
assert(combatIdx !== -1 && liveIdx > combatIdx, 'live check appears after combat block');
assert(moveIdx !== -1 && liveIdx < moveIdx, 'live check appears before move/idle code');

const parkCall = 'idleMilitary.park(';
assert(text.indexOf(parkCall) === -1, 'role source does not contain ' + parkCall);

if (failed) {
    console.error('contest-stale-longbow-harness: FAILED (' + failed + ')');
    process.exit(1);
}
console.log('contest-stale-longbow-harness: PASS');
process.exit(0);
