/*
 * Military CPU budget, wave gating, orphan retirement, parked creeps.
 * Does not need the Screeps VM.
 * Run: node test/military-budget-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const mb = require(path.join(ROOT, 'default/modules/militaryBudget.js'));
const remote = require(path.join(ROOT, 'default/modules/remoteBudget.js'));
const tools = require(path.join(ROOT, 'default/misc/tools.misc.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function calm(extra) {
    return Object.assign({
        bucket: 9000,
        avgCpu: 100,
        cpuLimit: 292,
        militaryAvg: 10,
        militaryBudget: 43.8,
        squads: 4,
    }, extra || {});
}

function testBudgetMath() {
    assert(Math.abs(mb.cpuBudget(292) - 43.8) < 0.01, '292 CPU keeps a 43.8 military budget, got ' + mb.cpuBudget(292));
    assert(Math.abs(tools.militaryCpuLimit(292) - mb.cpuBudget(292)) < 0.01, 'tools.misc and militaryBudget share the 15% limit');
    assert(tools.MILITARY_CPU_SHARE === 0.15, 'military share is 15%');

    global.Game = {time: 1, cpu: {limit: 292, bucket: 10000}};
    global.BUCKET_MAX = 10000;
    global.clamp = function (min, val, max) { return Math.max(min, Math.min(max, val)); };
    global.CPU_TASK_LIMITS = {};
    tools.CPULimits();
    assert(Math.abs(CPU_TASK_LIMITS.military - 43.8) < 0.01, 'CPULimits writes the 15% military limit, got ' + CPU_TASK_LIMITS.military);

    CPU_TASK_LIMITS.military = 0;
    const read = mb.readLimit(292);
    assert(read === CPU_TASK_LIMITS.military, 'readLimit returns the value stored on CPU_TASK_LIMITS');
    assert(Math.abs(read - 43.8) < 0.01, 'readLimit stores 43.8, got ' + read);
}

function testAssess() {
    assert(mb.assess(calm()).gated === false, 'a calm empire is not gated');
    // Bob t445u: military is never CPU-throttled. Bucket/CPU are reported, never gating.
    const low = mb.assess(calm({bucket: 500}));
    assert(low.bucketLow === true && low.gated === false, 'a low bucket is reported but does not gate');
    const hot = mb.assess(calm({avgCpu: 292 * 0.95 + 0.1}));
    assert(hot.cpuHot === true && hot.gated === false, 'a hot tick average is reported but does not gate');
    const over = mb.assess(calm({militaryAvg: 44}));
    assert(over.overCpu === true && over.gated === false, 'military CPU past its share is reported but does not gate');
    const all = mb.assess(calm({bucket: 0, avgCpu: 999, militaryAvg: 999}));
    assert(all.gated === false, 'every CPU signal at once still does not gate');
    assert(mb.assess(calm({squads: 15})).gated === false, '15 longbow squads are under the cap');
    const cap = mb.assess(calm({squads: 16}));
    assert(cap.overSquads === true && cap.gated === true, '16 longbow squads hit the count cap (not a CPU rule)');
    assert(mb.escalationBlocked(calm({bucket: 1000}), true) === false, 'owned-room defense is not gated');
    assert(mb.escalationBlocked(calm({bucket: 1000}), false) === false, 'offense is not gated by a low bucket');
    assert(mb.escalationBlocked(calm({squads: 16}), false) === true, 'offense still respects the squad cap');
}

function testWaveLog() {
    mb.reset();
    global.Game = {time: 50, cpu: {limit: 292, bucket: 100}};
    const lines = [];
    global.log = {a: (m) => lines.push(m)};
    assert(mb.noteWave('roomDenial', 'E1N1', {mode: 'ranged', waitFor: 4}) === true, 'first wave decision logs');
    assert(mb.noteWave('roomDenial', 'E1N1', {mode: 'ranged', waitFor: 4}) === false, 'the same decision next tick does not log again');
    assert(mb.noteWave('roomDenial', 'E1N1', {mode: 'ranged', waitFor: 2}) === true, 'a changed wave size logs');
    assert(mb.noteWave('stronghold', 'E1N1', {queue: true, waitFor: 2, reason: 'fill'}) === true, 'another op logs on its own');
    assert(lines.length === 3 && /MILITARY|wave/.test(lines[0] + ' wave'), 'three log lines, got ' + lines.length);
    const st = mb.stats();
    assert(st.waveChanges === 3, 'stats count wave changes, got ' + st.waveChanges);
    assert(st.gated === 0, 'bucket 100 does not gate in stats');
    assert(st.bucketLow === 1, 'stats still report the low bucket');
    delete global.log;
    mb.reset();
}

function testWaves() {
    const open = {base: 2, escalated: 4, gated: false, forming: 0, committed: 0, waves: 0, waveLimit: 8};
    const promoted = mb.strongholdDecision(open);
    assert(promoted.queue === true && promoted.waitFor === 4, 'a calm stronghold may promote a duo to a quad');

    const gated = mb.strongholdDecision(Object.assign({}, open, {gated: true}));
    assert(gated.queue === false && gated.reason === 'gate' && gated.waitFor === 2, 'a gated stronghold does not start a wave, and would have stayed a duo');

    const forming = mb.strongholdDecision(Object.assign({}, open, {gated: true, forming: 1}));
    assert(forming.queue === true && forming.waitFor === 2, 'a forming duo still fills, and is not promoted');

    const alive = mb.strongholdDecision(Object.assign({}, open, {committed: 2}));
    assert(alive.queue === false && alive.reason === 'alive', 'a live committed group blocks the next stronghold wave');

    const overlap = mb.strongholdDecision(Object.assign({}, open, {committed: 2, forming: 1}));
    assert(overlap.queue === false && overlap.reason === 'alive', 'a second forming group is not fed while the first is alive');

    const capped = mb.strongholdDecision(Object.assign({}, open, {waves: 8}));
    assert(capped.queue === false && capped.reason === 'cap', 'wave 8 hits the stronghold cap');
    const under = mb.strongholdDecision(Object.assign({}, open, {waves: 7}));
    assert(under.queue === true, 'wave 7 is still under the cap');

    const towers = mb.strongholdDecision({base: 4, escalated: 4, gated: false, forming: 0, committed: 0, waves: 0, waveLimit: 8});
    assert(towers.queue === true && towers.waitFor === 4, 'four towers still open as a quad');
    const towersHeld = mb.strongholdDecision({base: 4, escalated: 4, gated: true, forming: 0, committed: 0, waves: 0, waveLimit: 8});
    assert(towersHeld.queue === false && towersHeld.reason === 'gate', 'a gated quad baseline does not start');

    assert(mb.holdFreshWave(true, 0) === true, 'offensive waves hold when nothing is forming');
    assert(mb.holdFreshWave(true, 2) === false, 'a forming offensive wave is allowed to finish');
    assert(mb.holdFreshWave(false, 0) === false, 'a calm empire can start a wave');
    assert(mb.cappedWait(2, 4, true) === 2, 'escalation does not promote a duo while gated');
    assert(mb.cappedWait(2, 4, false) === 4, 'escalation still promotes a duo when open');
    assert(mb.cappedWait(4, 4, true) === 4, 'a tower quad baseline is not shrunk');

    const patrol = {needSquad: true, wantQuad: true, gated: false, forming: 0, committed: 0};
    const quad = mb.borderDecision(patrol);
    assert(quad.queue === 'squad' && quad.waitFor === 4, 'border patrol still sends a quad when open');
    const heldPatrol = mb.borderDecision(Object.assign({}, patrol, {gated: true}));
    assert(heldPatrol.queue === 'squad' && heldPatrol.waitFor === 2, 'a gated patrol still sends a duo; a solo flees a healer group');
    const finish = mb.borderDecision(Object.assign({}, patrol, {gated: true, forming: 1}));
    assert(finish.queue === 'squad' && finish.waitFor === 2, 'a forming patrol duo finishes as a duo');
    const busy = mb.borderDecision(Object.assign({}, patrol, {gated: true, committed: 4}));
    assert(busy.queue === 'none', 'a gated patrol does not stack another group');
    const solo = mb.borderDecision({needSquad: false, wantQuad: false, gated: false, forming: 0, committed: 0});
    assert(solo.queue === 'solo', 'a quiet border stays a solo');
}

function testCounts() {
    mb.reset();
    global.Game = {time: 10, cpu: {limit: 292, bucket: 9000}};
    mb.beginTick();
    mb.noteSquad({operation: 'stronghold', destination: 'E54S14', initialFormUp: true, misc: {sealed: true}});
    mb.noteSquad({operation: 'stronghold', destination: 'E54S14'});
    mb.noteSquad({operation: 'stronghold', destination: 'E54S14', recycling: true});
    mb.noteSquad({idleMil: 1});
    const counts = mb.opCounts('E54S14', 'stronghold');
    assert(counts.committed === 1 && counts.forming === 1, 'one committed and one forming stronghold body, got ' + counts.committed + '/' + counts.forming);
    assert(mb.squads() === 3, 'recycling is not counted, parked bodies are, got ' + mb.squads());
    assert(mb.opCounts('W0N0', 'stronghold').committed === 0, 'another target has no group');

    global._cpuWatchHeap = {
        tick: 10,
        phases: [{name: 'colonies', cpu: 1}, {name: 'military', cpu: 15}],
    };
    mb.notePhase();
    mb.notePhase();
    assert(Math.abs(mb.average() - 14) < 0.01, 'military phase delta is recorded once, got ' + mb.average());

    mb.reset();
    for (let i = 0; i < 30; i++) mb.noteUsed(i);
    let sum = 0;
    for (let i = 5; i <= 29; i++) sum += i;
    assert(Math.abs(mb.average() - sum / 25) < 0.01, 'the military average keeps 25 samples');
}

function testOrphanAndPark() {
    assert(mb.orphanAction({committed: true, operation: 'stronghold', destLive: false, spawnInRoom: false}) === 'suicide', 'a far orphan suicides');
    assert(mb.orphanAction({committed: true, operation: 'roomDenial', destLive: false, spawnInRoom: true}) === 'recycle', 'an orphan beside a spawn recycles');
    assert(mb.orphanAction({committed: true, operation: 'stronghold', destLive: true, spawnInRoom: false}) === 'keep', 'a live target op is kept');
    assert(mb.orphanAction({committed: false, operation: 'stronghold', destLive: false, spawnInRoom: false}) === 'keep', 'an uncommitted body is not retired here');
    assert(mb.orphanAction({committed: true, operation: 'borderPatrol', destLive: false, spawnInRoom: false}) === 'keep', 'border patrol is not an orphaned target op');

    const far = mb.parkedStep({hostileRange: 10, canRanged: true, canHeal: true});
    const melee = mb.parkedStep({hostileRange: 1, canAttack: true, hurt: true, canHeal: true});
    const quiet = mb.parkedStep({});
    assert(far.move === false && melee.move === false && quiet.move === false, 'parked military creeps do not path');
    assert(far.ranged === false, 'a hostile out of range is not chased');
    assert(melee.attack === true && melee.heal === true, 'in-range combat still fires in place');
}

function testRemoteShrink() {
    assert(Math.abs(remote.empireBudget(292) - 102.2) < 0.01, 'a full bucket keeps the 0.35 remote share');
    assert(Math.abs(remote.empireBudget(292, 7000) - 102.2) < 0.01, 'bucket 7000 keeps the full remote share');
    assert(Math.abs(remote.empireBudget(292, 6999) - 58.4) < 0.01, 'bucket under 7000 uses the 0.2 remote share, got ' + remote.empireBudget(292, 6999));

    global.Memory = {};
    global.MY_ROOMS = [];
    global.Game = {time: 100, cpu: {limit: 292, bucket: 9000}};
    const first = remote.refresh();
    assert(first && Math.abs(first.budget - 102.2) < 0.01 && first.low === 0, 'the first pick uses the full share');
    global.Game.time = 200;
    global.Game.cpu.bucket = 5000;
    const dropped = remote.refresh();
    assert(dropped && dropped.low === 1 && Math.abs(dropped.budget - 58.4) < 0.01, 'a bucket drop refreshes the smaller share');
    global.Game.time = 201;
    const held = remote.refresh();
    assert(held && held.tick === 200, 'a second low tick waits for the interval');
}

function testWiring() {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const spawnGlobal = read('default/modules/spawning/spawnGlobal.js');
    assert(spawnGlobal.indexOf('strongholdDecision') !== -1, 'stronghold spawn uses the wave decision');
    assert(spawnGlobal.indexOf('holdFreshWave') !== -1, 'room denial holds fresh waves');
    assert(spawnGlobal.indexOf('cappedWait') !== -1, 'room denial caps duo promotion');

    const spawnMisc = read('default/modules/spawning/spawnMisc.js');
    assert(spawnMisc.indexOf('borderDecision') !== -1, 'border patrol uses the wave decision');
    const defStart = spawnMisc.indexOf('Owned room under attack');
    const defEnd = spawnMisc.indexOf("mark('def'");
    const defense = spawnMisc.slice(defStart, defEnd);
    assert(defStart !== -1 && defense.indexOf('militaryBudget') === -1, 'owned-room defense does not consult the military gate');
    assert(defense.indexOf('longbowSquad') !== -1, 'owned-room defense still queues a squad');

    const idle = read('default/modules/spawning/spawnIdleMilitary.js');
    assert(idle.indexOf('shibMove') === -1, 'parked military creeps do not path');
    assert(idle.indexOf('parkedStep') !== -1, 'parked military creeps use the in-place step');

    const role = read('default/roles/role.longbowSquad.js');
    assert(role.indexOf('retireOrphan') !== -1 && role.indexOf('orphanAction') !== -1, 'committed squads retire when the op is gone');

    const graf = read('default/modules/module.grafana.js');
    assert(graf.indexOf('militaryBudget') !== -1 && graf.indexOf('militaryUsed') !== -1 && graf.indexOf('militaryGated') !== -1, 'segment 30 reports the military budget');

    const world = read('default/main.world.js');
    assert(world.indexOf('beginTick') !== -1 && world.indexOf('noteSquad') !== -1 && world.indexOf('notePhase') !== -1, 'squad counts and military CPU are sampled once a tick');

    const misc = read('default/misc/tools.misc.js');
    assert(misc.indexOf('adjustedCPULimit(totalLimit * 0.02') === -1, 'the unused 2% military limit is gone');
    assert(misc.indexOf("CPU_TASK_LIMITS['military'] = militaryCpuLimit(totalLimit)") !== -1, 'CPULimits writes the military limit that gets read');
}

testBudgetMath();
testAssess();
testWaves();
testWaveLog();
testCounts();
testOrphanAndPark();
testRemoteShrink();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('military-budget-harness ok');
