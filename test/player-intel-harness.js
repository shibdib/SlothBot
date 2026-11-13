/*
 * Per-player intel: decay, struggle unlocks, nuke timing, wave size.
 * Run: node test/player-intel-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const pi = require(path.join(__dirname, '../default/modules/playerIntel.js'));
const monitor = require(path.join(__dirname, '../default/modules/module.monitor.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function reset(time) {
    global.Memory = {};
    global.Game = {time: time || 1};
    global.FRIENDLIES = [];
    global.MY_USERNAME = 'Sloth';
    global.getResourceTotal = function () { return 0; };
}

function intelOf(extra) {
    return Object.assign({
        owner: 'Rival',
        safeModeAvailable: 1,
        rampartMedHP: 10e6,
    }, extra || {});
}

reset(1000);

assert(pi.rclSpread([3, 8, 8, 6]) === '8863', 'RCL spread is highest first');
assert(pi.noteHit('Rival', false, 1000) === 6, 'a shot in our room is 6 hate');
assert(pi.noteHit('Rival', true, 1000) === 8, 'a remote shot adds 2');
assert(pi.noteKill('Rival', 1000) === 16, 'a kill adds 8');
assert(pi.hateOf('Rival', 1000 + pi.DECAY_TICKS) === 15, 'hate drops by 1 after 3000 quiet ticks');
assert(pi.hateOf('Rival', 1000 + pi.DECAY_TICKS * 20) === 0, 'hate reaches 0 and stops');

reset(2000);
pi.seal('Rival', {n: 4, levels: [8, 8, 6, 3], energy: 450000, eco: 40}, 2000);
const sealed = Memory._pi.Rival;
assert(sealed.n === 4 && sealed.g === 4, 'GCL floor is the owned-room count');
assert(sealed.rcl === '8863', 'sealed RCL spread');
assert(sealed.e === 450, 'energy is stored in thousands');
assert(pi.economyNudge('Rival', 2000) === -8, 'a rich economy is a small penalty');
pi.seal('Poor', {n: 1, levels: [4], energy: 5000, eco: 4}, 2000);
assert(pi.economyNudge('Poor', 2000) === 12, 'a drained player ranks a little higher');

reset(3000);
const room = {
    name: 'E37S12',
    labs: [1, 2, 3, 4],
    terminal: {store: {energy: 8000, XLHO2: 3000, XGHO2: 1500}},
    hostileCreeps: [{
        owner: {username: 'Rival'},
        body: [{type: 'heal', boost: 'XLHO2'}, {type: 'move'}],
    }],
};
pi.observe(room, {
    owner: 'Rival',
    name: 'E37S12',
    safeModeAvailable: 2,
    safemode: 8000,
}, 3000);
let sm = Memory._pi.Rival.sm.E37S12;
assert(sm.c === 2 && sm.u === 3000 && sm.lab === 4 && sm.stk === 5, 'vision stores charges, labs, and terminal stock: ' + JSON.stringify(sm));
assert(pi.knownBooster('Rival', 3000) === true, 'one boosted creep marks the player');
pi.observe(room, {owner: 'Rival', name: 'E37S12', safeModeAvailable: 2, safemode: 8000}, 3200);
assert(Memory._pi.Rival.sm.E37S12.u === 3000, 'the same safe-mode activation does not refresh last-used');
pi.observe(room, {owner: 'Rival', name: 'E37S12', safeModeAvailable: 1}, 3400);
assert(Memory._pi.Rival.sm.E37S12.u === 3400, 'a spent charge updates last-used');
assert((Memory._pi.Rival.lab || 0) === 4 && (Memory._pi.Rival.term || 0) === 1, 'lab and terminal totals follow the rooms we saw');

const bad = {
    name: 'E1S1',
    get labs() { throw new Error('boom'); },
};
assert(pi.observe(bad, {owner: 'Other', safeModeAvailable: 1}, 3500) === undefined, 'a scan error does not escape');

reset(4000);
const fight = intelOf();
pi.noteStruggle('E37S12', 'Rival', 'body', 4, 4000, fight);
assert(pi.blocked('E37S12', 'Rival', fight, 4000) === false, 'one failure does not block the room');
assert(pi.avoidScore('E37S12', 'Rival', fight, 4001) === 12000, 'one failure is a soft penalty');
pi.noteStruggle('E37S12', 'Rival', 'stall', 8, 4100, fight);
assert(pi.blocked('E37S12', 'Rival', fight, 4100) === true, 'two failures block the room');
global.Game.time = 4200;
global.getResourceTotal = function (key) {
    return (key === 'XLHO2' || key === 'XGHO2') ? 1000 : 0;
};
assert(pi.blocked('E37S12', 'Rival', fight, 4200) === false, 'T3 heal and tough unlock one retry');
pi.noteStruggle('E37S12', 'Rival', 'body', 8, 4300, fight);
assert(pi.blocked('E37S12', 'Rival', fight, 4300) === true, 'failing again with boosts already up re-blocks');
const spent = intelOf({safeModeAvailable: 0, safeModeCooldown: 90000});
assert(pi.blocked('E37S12', 'Rival', spent, 4400) === false, 'a spent safe-mode charge unlocks the room');
pi.noteStruggle('E37S12', 'Rival', 'losses', 9, 4500, spent);
assert(pi.blocked('E37S12', 'Rival', spent, 4500) === true, 'the same cooldown does not unlock twice');
const thin = intelOf({safeModeAvailable: 0, safeModeCooldown: 90000, rampartMedHP: 4e6});
assert(pi.blocked('E37S12', 'Rival', thin, 4600) === false, 'ramparts down 30% unlock the room');

reset(5000);
pi.noteStruggle('E54S14', 'Invader', 'stall', 6, 5000, {rampartMedHP: 8e6});
pi.noteStruggle('E54S14', 'Invader', 'body', 6, 5100, {rampartMedHP: 8e6});
assert(!Memory._pi || !Memory._pi.Invader, 'invader strongholds are not a player row');
assert(Memory._px && Memory._px.E54S14 && Memory._px.E54S14.f === 2, 'stronghold struggle is stored on the room');
assert(pi.blocked('E54S14', 'Invader', {rampartMedHP: 8e6}, 5100) === true, 'a stalled stronghold is not re-queued');

reset(6000);
pi.noteStruggle('E38S13', 'Rival', 'w', 2, 6000, {safeModeAvailable: 0, rampartMedHP: 12e6});
pi.noteStruggle('E38S13', 'Rival', 'w', 2, 6100, {safeModeAvailable: 0, rampartMedHP: 12e6});
const open = {safeModeAvailable: 3, owner: 'Rival'};
const shut = {safeModeAvailable: 0, owner: 'Rival'};
assert(pi.safeCoversImpact(open, 6100) === true, 'charges and a clear cooldown can cover the impact');
assert(pi.safeCoversImpact(shut, 6100) === false, 'no charges cannot cover the impact');
assert(pi.wantsNuke('E38S13', 'Rival', shut, 6100) === true, 'two failures and no safe mode ask for a nuke');
assert(pi.wantsNuke('E38S13', 'Rival', open, 6100) === false, 'a room that can still safe mode waits');
const cooling = {safeModeAvailable: 1, safeModeCooldown: 6100 + 40000, owner: 'Rival'};
assert(pi.safeCoversImpact(cooling, 6100) === false, 'cooldown still up at impact time cannot cover');
assert(pi.nukeDelta('E38S13', 'Rival', shut, 6200) < pi.nukeDelta('E38S13', 'Rival', open, 6200), 'an uncovered room outranks one that can safe mode');
assert(pi.nukeDelta('E38S13', 'Rival', shut, 6200) < -500, 'repeated failure adds to the uncovered preference');

reset(7000);
assert(pi.sizedWait('Rival', 2, false, 7000) === 2, 'an unknown player keeps the duo');
pi.noteBoost('Rival', 7000);
assert(pi.sizedWait('Rival', 2, false, 7000) === 4, 'a known booster steps the wave to a quad');
assert(pi.sizedWait('Rival', 2, true, 7000) === 2, 'the CPU gate still holds the wave at a duo');
assert(pi.sizedWait('Rival', 4, false, 7000) === 4, 'a quad is not grown past 4');

reset(8000);
for (let i = 0; i < 9; i++) pi.noteHit('P' + i, false, 8000 + i);
assert(Object.keys(Memory._pi).length <= 8, 'the player table stays at 8, got ' + Object.keys(Memory._pi).length);
assert(!Memory._pi.P0, 'the oldest quiet row is the one evicted');
const stuffed = Memory._pi[Object.keys(Memory._pi)[0]];
stuffed.sm = {E37S12: {c: 1, d: 90000, u: 8000, lab: 10, stk: 20, t: 8000, term: 1}};
stuffed.x = {E37S12: {f: 2, l: 8, a: 2, y: 'b', t: 8000, c: 1, hp: 12, boost: 1}};
stuffed.rcl = '88888888';
const bytes = JSON.stringify(stuffed).length;
assert(bytes < 500, 'one player record stays under 500 bytes, got ' + bytes);

const rows = pi.monitorRows(9000);
assert(rows && rows.length <= 3, 'segment 32 keeps at most three players');
assert(rows[0].u && rows[0].u.length <= 12, 'names are clipped to 12');
assert(JSON.stringify(rows).length < 200, 'the segment block stays under 200 bytes, got ' + JSON.stringify(rows).length);

pi.prune(8000 + 100000);
assert(Memory._pi, 'a hated player survives the cold prune');

const summary = monitor.buildSummary({
    time: 1, bucket: 1, cpuAvg: 1, cpuLimit: 1, errors: 0, rooms: [],
    pi: [{u: 'Rival', h: 9, n: 2, e: 10, b: 2, x: 1}],
    emp: {raw: 5, bat: 1, gov: 1, ops: 0, bh: 0, t3: {}},
});
let lo = 0;
let hi = 12000;
while (lo < hi) {
    const mid = (lo + hi) >> 1;
    summary.pad = new Array(mid + 1).join('x');
    if (JSON.stringify(summary).length > 9000) hi = mid;
    else lo = mid + 1;
}
summary.pad = new Array(lo + 1).join('x');
const trimmed = JSON.parse(monitor.fit(summary));
assert(!trimmed.pi, 'pi is dropped once the segment is tight');
assert(trimmed.emp && trimmed.emp.raw === 5, 'emp stays after pi is dropped');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
assert(read('default/modules/module.diplomacy.js').indexOf('playerIntel') !== -1, 'war ranking reads player intel');
assert(read('default/modules/highCommand/hcCampaign.js').indexOf('focusBlocked') !== -1, 'campaign focus moves off a blocked room');
assert(read('default/modules/highCommand/hcUtils.js').indexOf('avoidScore') !== -1, 'room score includes struggle');
assert(read('default/modules/highCommand/hcNukes.js').indexOf('wantsNuke') !== -1, 'nukes can fire on a room we cannot crack');
assert(read('default/modules/spawning/spawnGlobal.js').indexOf('sizedWait') !== -1, 'wave size asks about boosters');
assert(read('default/roles/role.longbowSquad.js').indexOf('knownBooster') !== -1, 'the first wave waits for T3 against a booster');
assert(read('default/modules/module.monitor.js').indexOf('summary.pi') !== -1, 'segment 32 carries the summary');
assert(read('default/prototypes/prototype.room.js').indexOf("require('playerIntel').observe") !== -1, 'intel scans update the record');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('player intel ok');
