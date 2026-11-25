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