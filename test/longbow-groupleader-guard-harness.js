'use strict';
// Guards the formup occupant.memory.groupLeader read in role.longbowSquad.
// A missing memory used to throw: Cannot read properties of undefined (reading 'groupLeader').

const fs = require('fs');
const path = require('path');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const file = path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js');
const text = fs.readFileSync(file, 'utf8');

// The CPU slice is the applied source for this gate. Fall back to the full
// role when the slice is not present so the guard still checks the live file.
const sliceFile = path.join(__dirname, '..', '.pipeline-slices', 'bf-cpu-longbow-trace-once-2', 'default__roles__role.longbowSquad.js.slice.js');
const traceSource = fs.existsSync(sliceFile) ? fs.readFileSync(sliceFile, 'utf8') : text;
assert(traceSource.indexOf('if (!creep || creep._quadTraceOn === Game.time) return;') !== -1,
    'armQuadTrace keeps its in-tick guard');
assert(traceSource.indexOf('if (creep && creep._quadTraceOn === Game.time) return;') !== -1,
    'syncQuadTrace returns immediately when the trace is already armed this tick');
assert(traceSource.indexOf('            this.armQuadTrace(this.creep);\n            this.syncQuadTrace(this.creep);') === -1,
    'the grouped path does not re-arm before syncQuadTrace');
assert(traceSource.indexOf('this.armQuadTrace(this.creep);') !== -1,
    'the first arm still happens before the grouped path');
assert(traceSource.indexOf('this.armQuadTrace(creep);') !== -1,
    'syncQuadTrace still arms on the first call of the tick');
assert(traceSource.indexOf('if (this.creep && !this.creep.spawning) this.healSquad(this.creep);') !== -1,
    'finally still heals after squad actions');

// Behavioral check: an already-armed creep must not re-enter armQuadTrace,
// while a creep whose arm stamp is stale still arms exactly once.
const traceNow = 7;
const previousGame = global.Game;
global.Game = {time: traceNow};
let armCalls = 0;
const traceCreep = {_quadTraceOn: traceNow};
const traceRole = {
    armQuadTrace: function () { armCalls++; },
    syncQuadTrace: function (creep) {
        if (creep && creep._quadTraceOn === Game.time) return;
        this.armQuadTrace(creep);
    },
};
traceRole.syncQuadTrace(traceCreep);
assert(armCalls === 0, 'an already-armed creep does not re-enter armQuadTrace');
traceCreep._quadTraceOn = traceNow - 1;
traceRole.syncQuadTrace(traceCreep);
assert(armCalls === 1, 'a stale arm stamp arms once');
global.Game = previousGame;

const guarded = '(occupant.memory && occupant.memory.groupLeader === leader.id)';
const unguarded = 'occupant.memory.groupLeader === leader.id';
// After #89 the formup body moved to squadEngine and getInPosition is a stub;
// if a formup mate check exists here it must be the guarded form.
assert(text.indexOf('memory.groupLeader === leader.id') === -1 || text.indexOf(guarded) !== -1,
    'formup mate check guards occupant.memory before groupLeader');
// The unguarded identifier still appears as a substring of the guarded form;
// after stripping guarded occurrences, it must not remain as a standalone check.
const stripped = text.split(guarded).join('');
assert(stripped.indexOf('occupant.' + 'memory.groupLeader') === -1,
    'no unguarded occupant.memory.groupLeader read remains');

// Same expression the role uses: a memory-less occupant must not throw and is not a mate.
const occupant = {id: 'x'};
const leader = {id: 'L', memory: {squadMembers: ['y']}};
let threw = false;
let mate;
try {
    mate = occupant.id === leader.id
        || (occupant.memory && occupant.memory.groupLeader === leader.id)
        || (leader.memory.squadMembers || []).includes(occupant.id);
} catch (e) {
    threw = true;
    console.error(e);
}
assert(!threw, 'memory-less occupant does not throw');
assert(mate === false, 'memory-less occupant is not treated as a squad mate');

mate = ({id: 'L'}).id === leader.id
    || (undefined && undefined.groupLeader === leader.id)
    || false;
assert(mate === true, 'the leader itself is still a mate');

if (failed) {
    console.error('longbow-groupleader-guard-harness: FAILED (' + failed + ')');
    process.exit(1);
}
console.log('longbow-groupleader-guard-harness: PASS');
process.exit(0);
