/*
 * SB-24 dojo regression: a squad body boxed in next to its own spawn must ask
 * its neighbours to step off after SPAWN_JAM_TICKS idle ticks.
 * Run: node test/squad-spawn-unjam-harness.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
function assert(cond, msg) { if (!cond) { failed++; console.error('FAIL ' + msg); } }

const mem = {};
assert(shape.trackJam(mem, 23, 24, 'W0N1', 100) === 0, 'first sight counts 0');
assert(shape.trackJam(mem, 23, 24, 'W0N1', 101) === 1, 'second tick on the same tile counts 1');
assert(shape.trackJam(mem, 23, 24, 'W0N1', 101) === 1, 'a second call in the same tick does not double count');
assert(shape.trackJam(mem, 23, 24, 'W0N1', 102) === 2, 'third tick counts 2');
assert(!shape.jamDue(2), 'not due before SPAWN_JAM_TICKS');
assert(shape.trackJam(mem, 23, 24, 'W0N1', 103) === 3 && shape.jamDue(3), 'due at SPAWN_JAM_TICKS');
assert(shape.trackJam(mem, 24, 24, 'W0N1', 104) === 0, 'moving resets the count');
assert(shape.trackJam(mem, 24, 24, 'W0N1', 110) === 0, 'a gap in ticks resets the count');
assert(shape.trackJam(null, 1, 1, 'W0N1', 1) === 0, 'no memory is safe');

// Wiring: the role calls the rule every tick, before idle/boost handling, and
// only asks non-squad creeps via pathTraffic.vacatePos.
const src = fs.readFileSync(path.join(__dirname, '../default/roles/role.longbowSquad.js'), 'utf8');
assert(/vacatePos\s*\}\s*=\s*require\("pathTraffic"\)/.test(src), 'role imports vacatePos');
assert(src.indexOf('this.unjamSpawnApron();') > 0 && src.indexOf('this.unjamSpawnApron();') < src.indexOf('this.creep.memory.idleMil) {'), 'role runs unjam before idle handling');
assert(/role === 'longbowSquad'\) continue;/.test(src), 'squad mates are never shoved');
assert(/let near = this\.isSquadCommitted\(creep\);/.test(src), 'a committed wave is unjammed anywhere, not only beside a spawn');

assert(/if \(role === 'labTech'\) continue;/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js'), 'utf8')), 'unjam never shoves the labTech');
if (failed) { console.error(failed + ' failed'); process.exit(1); }
console.log('squad-spawn-unjam-harness ok');
