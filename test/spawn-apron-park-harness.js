/*
 * Idle / parked creeps must not sit on the 8 tiles around a spawn.
 * Hub manager and seated fast fillers stay. Military and squads are exempt.
 * No Screeps VM. Run: node test/spawn-apron-park-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CREEP = path.join(ROOT, 'default/prototypes/prototype.creep.js');
const SCHED = path.join(ROOT, 'default/modules/module.scheduler.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const creepSrc = fs.readFileSync(CREEP, 'utf8');
const schedSrc = fs.readFileSync(SCHED, 'utf8');

const begin = '// BEGIN spawnExitPark';
const end = '// END spawnExitPark';
const a = creepSrc.indexOf(begin);
const b = creepSrc.indexOf(end);
assert(a >= 0 && b > a, 'spawnExitPark markers present');

const helpers = new Function(`
    function spawnApronRange(room, x, y) {
        const spawns = room.spawns || [];
        let min = 99;
        for (let i = 0; i < spawns.length; i++) {
            const s = spawns[i];
            if (!s || !s.my || !s.pos) continue;
            const r = Math.max(Math.abs(s.pos.x - x), Math.abs(s.pos.y - y));
            if (r < min) min = r;
        }
        return min;
    }
    function isSquadCreep(c) { return !!(c && c.memory && c.memory._squad); }
    function isQuadCreep(c) { return !!(c && c.memory && c.memory._quad); }
    function isIdleParked(c) {
        const mem = c && c.memory;
        if (!mem) return false;
        return !!(mem.onContainer || mem.inPosition || mem.inPlace || mem.role === 'hubManager');
    }
    ${creepSrc.slice(a + begin.length, b)}
    return {onSpawnExitTile: onSpawnExitTile, spawnExitParkScore: spawnExitParkScore, spawnParkExempt: spawnParkExempt};
`)();

const {onSpawnExitTile, spawnExitParkScore, spawnParkExempt} = helpers;

const room = {spawns: [{my: true, pos: {x: 21, y: 25}}]};

assert(onSpawnExitTile(room, 21, 26) === true, 'south of spawn is one of the 8');
assert(onSpawnExitTile(room, 22, 26) === true, 'southeast of spawn is one of the 8');
assert(onSpawnExitTile(room, 20, 24) === true, 'northwest of spawn is one of the 8');
assert(onSpawnExitTile(room, 21, 25) === false, 'the spawn tile itself is not an exit');
assert(onSpawnExitTile(room, 21, 27) === false, 'range 2 is not one of the 8');
assert(onSpawnExitTile(room, 25, 25) === false, 'far from spawn is not an exit');

assert(spawnExitParkScore(1, false) === -Infinity,
    'idle creep must not park on a spawn exit tile');
assert(spawnExitParkScore(1, true) === -12,
    'hub / fastfill / military keep the old apron penalty');
assert(spawnExitParkScore(2, false) === -12, 'range 2 stays a score penalty');
assert(spawnExitParkScore(3, false) === 0, 'off the apron is fine');

function creep(over) {
    return {pos: {x: 21, y: 26}, memory: Object.assign({}, over)};
}

assert(spawnParkExempt(creep({role: 'hauler'})) === false, 'idle hauler is not exempt');
assert(spawnParkExempt(creep({role: 'drone'})) === false, 'idle drone is not exempt');
assert(spawnParkExempt(creep({role: 'hubManager'})) === true, 'hub manager is exempt');
assert(spawnParkExempt(creep({role: 'fastFiller', inPlace: 1})) === true, 'seated fast filler is exempt');
assert(spawnParkExempt({
    pos: {x: 22, y: 25},
    memory: {role: 'fastFiller', seat: {x: 22, y: 25}},
}) === true, 'fast filler on its seat is exempt');
assert(spawnParkExempt({
    pos: {x: 21, y: 26},
    memory: {role: 'fastFiller', seat: {x: 22, y: 25}},
}) === false, 'fast filler off its seat is not exempt');
assert(spawnParkExempt(creep({role: 'attacker', military: true})) === true, 'military is exempt');
assert(spawnParkExempt(creep({role: 'longbow', grouped: true})) === true, 'grouped squad is exempt');
assert(spawnParkExempt(creep({role: 'longbow', _squad: true})) === true, 'squad body is exempt');
assert(spawnParkExempt(creep({role: 'stationaryHarvester', onContainer: 1})) === true,
    'a miner on its pad is exempt');

// Forbidding the 8 idle tiles leaves at least one spawn exit free of idle creeps,
// even when hub / fastfill occupy some of them.
const eight = [];
for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue;
        eight.push({x: 21 + dx, y: 25 + dy});
    }
}
assert(eight.length === 8, 'a spawn has eight adjacent tiles');
for (let i = 0; i < eight.length; i++) {
    assert(spawnExitParkScore(1, false) === -Infinity,
        'idle park never takes spawn exit ' + eight[i].x + ',' + eight[i].y);
}

assert(creepSrc.indexOf('if (onSpawnExit && this.parkOffBunkerTraffic(true))') !== -1
    || creepSrc.indexOf('if (onSpawnExit && creep.parkOffBunkerTraffic(true))') !== -1,
    'idle getter steps off a spawn exit even after idleSet');

assert(creepSrc.indexOf('const allowSpawnExit = spawnParkExempt(this);') !== -1,
    'parkOffBunkerTraffic exempts hub / fastfill / military');
assert(creepSrc.indexOf('if (!onSpawnExit && milCpu.parkEarlyExit') !== -1,
    'a creep on a spawn exit does not early-exit parking');
assert(schedSrc.indexOf('if (f.onSpawnExit && !f.spawnJob) return false;') !== -1,
    'idle skip does not ignore a creep on a spawn exit');
assert(schedSrc.indexOf('onSpawnEight(creep.room, pos.x, pos.y)') !== -1,
    'economyIdleSkip re-runs the getter on a spawn exit');

assert(creepSrc.slice(a, b).indexOf('Game.time %') < 0, 'spawn parking has no tick skipping');

if (failed) {
    process.exit(1);
}
console.log('spawn-apron-park-harness: PASS');
process.exit(0);
