'use strict';

const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js');
const src = fs.readFileSync(file, 'utf8');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const BEGIN = '// BEGIN contestOrphan';
const END = '// END contestOrphan';
const b = src.indexOf(BEGIN);
const e = src.indexOf(END);
if (b < 0 || e < 0 || e < b) {
    console.error('FAIL contestOrphan markers missing');
    process.exit(1);
}
const block = src.slice(b + BEGIN.length, e);
const contestOrphan = new Function(block + '; return contestOrphan;')();

check(contestOrphan({operation: 'contestRemote'}) === true, 'orphan contestRemote with no destination should be true');
check(contestOrphan({operation: 'contestRemote', destination: 'E47S24'}) === false, 'destination set should be false');
check(contestOrphan({operation: 'contestRemote', idleMil: true}) === false, 'idleMil should be false');
check(contestOrphan({operation: 'contestRemote', recycling: true}) === false, 'recycling should be false');
check(contestOrphan({operation: 'borderPatrol'}) === false, 'borderPatrol should be false');
check(contestOrphan({}) === false, 'empty memory should be false');
check(contestOrphan(undefined) === false, 'undefined memory should be false');

const callLine = 'if (this.retireContestOrphan()) return;';
const orphanLine = 'if (this.retireOrphan()) return;';
const housekeepLine = 'if (this.housekeeping())';
const perfStart = src.indexOf('performRoleActions() {');
const iCall = src.indexOf(callLine);
const iOrphan = src.indexOf(orphanLine);
const iHousekeep = src.indexOf(housekeepLine);
check(perfStart >= 0, 'performRoleActions definition not found');
check(iCall >= 0, 'role source missing retireContestOrphan call');
check(iOrphan >= 0 && iCall > iOrphan, 'retireContestOrphan call must come after retireOrphan call');
check(iHousekeep >= 0 && iCall < iHousekeep, 'retireContestOrphan call must come before housekeeping');
check(iCall > perfStart, 'retireContestOrphan call must be inside performRoleActions');

if (failed) {
    process.exit(1);
}
console.log('contest-orphan-harness: PASS');
process.exit(0);
