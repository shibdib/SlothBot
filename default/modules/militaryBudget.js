/*
 * Military CPU budget.
 *
 * The unused CPU_TASK_LIMITS.military value (tools.misc) is 15% of the
 * account limit. The 25-tick military phase average, the bucket and the
 * tick average are still measured and reported (bucketLow / cpuHot /
 * overCpu), but they no longer gate anything: Bob's rule (t445u) is that
 * military is never CPU-throttled, because waves held or shrunk for CPU
 * lose ops. Only the longbowSquad count cap (not a CPU rule) holds
 * offensive, stronghold, and patrol escalation. Owned-room defense never.
 *
 * Squad counts are filled once per tick from the creep loop. No second scan.
 */

'use strict';

// The military ratio lives in tools.misc (MILITARY_CPU_SHARE). Read it from
// there so the 15% is defined once. 0.15 is the harness fallback.
let SHARE = 0.15;
try {
    const tools = require('tools.misc');
    if (tools && tools.MILITARY_CPU_SHARE) SHARE = tools.MILITARY_CPU_SHARE;
} catch (e) { /* harness has no screeps require map */
}
const SQUAD_CAP = 16;
const WINDOW = 25;
const BUCKET_MIN = 7000;
const CPU_RATIO = 0.95;
const WAVE_CAP = 8;

const samples = [];
let phaseTick = -1;
let gateTick = -1;
let gateCache = null;
let tally = null;

// Shared CPU-share helper from tools.misc. The local formula is only a
// fallback for harnesses where tools.misc cannot be resolved by name.
const FALLBACK_CPU_LIMIT = 20;

// Account limit, or the shared default when none is available.
function effectiveLimit(limit) {
    try {
        const tools = require('tools.misc');
        if (tools && tools.cpuLimitOrDefault) return tools.cpuLimitOrDefault(limit);
    } catch (e) { /* harness has no screeps require map */
    }
    return limit > 0 ? limit : FALLBACK_CPU_LIMIT;
}

function cpuShare(limit, ratio) {
    try {
        const tools = require('tools.misc');
        if (tools && tools.cpuShare) return tools.cpuShare(limit, ratio);
    } catch (e) { /* harness has no screeps require map */
    }
    return Math.round(effectiveLimit(limit) * ratio * 10) / 10;
}

function cpuBudget(limit) {
    return cpuShare(limit, SHARE);
}

// Write the 15% limit, then return the value the rest of the tick reads.
function readLimit(cpuLimit) {
    const lim = cpuLimit;
    let value = cpuBudget(lim);
    try {
        const tools = require('tools.misc');
        if (tools && tools.militaryCpuLimit) value = tools.militaryCpuLimit(lim);
    } catch (e) { /* harness has no screeps require map */
    }
    if (typeof CPU_TASK_LIMITS !== 'undefined') {
        CPU_TASK_LIMITS.military = value;
        return CPU_TASK_LIMITS.military;
    }
    return value;
}

function assess(view) {
    const v = view || {};
    const limit = effectiveLimit(v.cpuLimit);
    const budget = v.militaryBudget > 0 ? v.militaryBudget : cpuBudget(limit);
    const used = +v.militaryAvg || 0;
    const squads = v.squads || 0;
    const cap = v.squadCap > 0 ? v.squadCap : SQUAD_CAP;
    const bucketLow = (+v.bucket || 0) < BUCKET_MIN;
    const cpuHot = (+v.avgCpu || 0) > limit * CPU_RATIO;
    const overCpu = used > budget;
    const overSquads = squads >= cap;
    return {
        // CPU/bucket state is informational only. The squad cap is a count rule.
        gated: overSquads,
        bucketLow: bucketLow,
        cpuHot: cpuHot,
        overCpu: overCpu,
        overSquads: overSquads,
        budget: budget,
        used: used,
        squads: squads,
        cap: cap,
    };
}

function escalationBlocked(view, defense) {
    if (defense) return false;
    return assess(view).gated;
}

function average() {
    if (!samples.length) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i];
    return sum / samples.length;
}

function noteUsed(spent) {
    const n = spent > 0 ? spent : 0;
    samples.push(n);
    if (samples.length > WINDOW) samples.shift();
}

function phaseSpent() {
    if (typeof global === 'undefined' || !global._cpuWatchHeap) return null;
    const h = global._cpuWatchHeap;
    if (!h || h.tick !== Game.time || !h.phases) return null;
    let prev = 0;
    let spent = 0;
    let seen = false;
    for (let i = 0; i < h.phases.length; i++) {
        const p = h.phases[i];
        if (!p) continue;
        const delta = p.spent != null ? p.spent : (p.cpu - prev);
        if (p.cpu != null) prev = p.cpu;
        if (p.name === 'military') {
            seen = true;
            if (delta > 0) spent += delta;
        }
    }
    return seen ? spent : null;
}

function notePhase() {
    if (typeof Game === 'undefined') return;
    if (phaseTick === Game.time) return;
    const spent = phaseSpent();
    if (spent == null) return;
    phaseTick = Game.time;
    noteUsed(spent);
}

function beginTick() {
    if (typeof Game === 'undefined') return;
    tally = {tick: Game.time, squads: 0, ops: Object.create(null)};
}

function noteSquad(mem) {
    if (!mem || mem.recycling) return;
    if (!tally || typeof Game === 'undefined' || tally.tick !== Game.time) beginTick();
    if (!tally) return;
    tally.squads++;
    const op = mem.operation;
    const dest = mem.destination;
    if (!op || !dest) return;
    if (op !== 'stronghold' && op !== 'roomDenial' && op !== 'borderPatrol') return;
    const committed = !!(mem.initialFormUp || (mem.misc && mem.misc.sealed));
    let bag = tally.ops[op];
    if (!bag) bag = tally.ops[op] = Object.create(null);
    let row = bag[dest];
    if (!row) row = bag[dest] = {forming: 0, committed: 0};
    if (committed) row.committed++;
    else row.forming++;
}

function opCounts(dest, operation) {
    if (!tally || typeof Game === 'undefined' || tally.tick !== Game.time) {
        return {forming: 0, committed: 0};
    }
    const bag = tally.ops[operation];
    const row = bag && dest && bag[dest];
    if (!row) return {forming: 0, committed: 0};
    return row;
}

function squads() {
    if (!tally || typeof Game === 'undefined' || tally.tick !== Game.time) return 0;
    return tally.squads || 0;
}

function liveView() {
    const limit = effectiveLimit(typeof Game !== 'undefined' && Game.cpu ? Game.cpu.limit : 0);
    const bucket = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.bucket) || 0;
    let avgCpu = 0;
    try {
        avgCpu = require('hcReadiness').averageTickCpu();
    } catch (e) {
        avgCpu = 0;
    }
    return {
        bucket: bucket,
        avgCpu: avgCpu,
        cpuLimit: limit,
        militaryAvg: average(),
        militaryBudget: readLimit(limit),
        squads: squads(),
    };
}

function currentGate() {
    if (typeof Game === 'undefined') return assess({});
    if (gateTick === Game.time && gateCache && gateCache._phase === phaseTick) return gateCache;
    gateTick = Game.time;
    gateCache = assess(liveView());
    gateCache._phase = phaseTick;
    return gateCache;
}

function blocked() {
    return currentGate().gated;
}

function holdFreshWave(gated, forming) {
    return !!gated && !(forming > 0);
}

function cappedWait(base, escalated, gated) {
    const b = base >= 4 ? 4 : 2;
    let wait = escalated >= 4 ? 4 : (escalated >= 2 ? escalated : b);
    if (wait < 2) wait = b;
    if (gated && b < 4) return 2;
    return wait;
}

function strongholdDecision(input) {
    const v = input || {};
    const waves = v.waves || 0;
    const limit = v.waveLimit > 0 ? v.waveLimit : WAVE_CAP;
    const base = v.base >= 4 ? 4 : 2;
    let waitFor = v.escalated >= 4 ? 4 : (v.escalated >= 2 ? v.escalated : base);
    if (waitFor < 2) waitFor = base;
    if (v.gated && base < 4) waitFor = 2;
    if (waves >= limit) return {queue: false, waitFor: waitFor, reason: 'cap'};
    const forming = v.forming || 0;
    const committed = v.committed || 0;
    if (committed > 0) return {queue: false, waitFor: waitFor, reason: 'alive'};
    if (v.gated && forming === 0) return {queue: false, waitFor: waitFor, reason: 'gate'};
    return {queue: true, waitFor: waitFor, reason: 'fill'};
}

function borderDecision(input) {
    const v = input || {};
    const needSquad = !!v.needSquad;
    const gated = !!v.gated;
    const forming = v.forming || 0;
    const committed = v.committed || 0;
    // The response is suppressed (towers hold the room): queue nothing and
    // let any forming creeps go. releaseForming skips committed ones.
    if (v.suppressed) return {queue: 'none', waitFor: 1, release: forming > 0};
    const plannedWait = !needSquad ? 1 : (v.wantQuad && !gated ? 4 : 2);
    // A forming group sized for a bigger wave than the plan now wants is
    // released to the smaller effective size, including when the gate
    // downgrades a quad to a duo. Otherwise the creeps wait for members
    // that will never spawn (the queue is already satisfied at the
    // smaller size). Committed groups are never released.
    const release = forming > 0 && committed === 0 && plannedWait < 4;
    if (!needSquad) return {queue: 'solo', waitFor: 1, release: release};
    if (gated && committed > 0) return {queue: 'none', waitFor: 2, release: false};
    // A solo flees a healer group and never resumes. A gated patrol still
    // sends the duo; only a live committed group blocks another wave.
    if (gated) return {queue: 'squad', waitFor: 2, release: release};
    return {queue: 'squad', waitFor: plannedWait, release: release};
}

// Shrink the wait of a forming border-patrol group so it does not sit for
// members that will never spawn. Committed creeps are left alone. Returns the
// number of forming creeps for this destination, including ones already shrunk.
function releaseForming(creeps, dest, waitFor) {
    let forming = 0;
    for (const creep of Object.values(creeps || {})) {
        const mem = creep && creep.my && creep.memory;
        if (!mem || mem.recycling || mem.role !== 'longbowSquad') continue;
        if (mem.operation !== 'borderPatrol' || mem.destination !== dest) continue;
        if (mem.initialFormUp || (mem.misc && mem.misc.sealed)) continue;
        forming++;
        if (mem.misc && mem.misc.waitFor > waitFor) mem.misc = Object.assign({}, mem.misc, {waitFor});
    }
    return forming;
}

// Committed siege creeps whose target op is gone. Recycle beside a spawn,
// suicide anywhere else so they do not path home.
function orphanAction(input) {
    const v = input || {};
    if (!v.committed) return 'keep';
    if (v.operation !== 'roomDenial' && v.operation !== 'stronghold') return 'keep';
    if (v.destLive) return 'keep';
    return v.spawnInRoom ? 'recycle' : 'suicide';
}

// Parked military creeps shoot in place. They do not path.
function parkedStep(input) {
    const v = input || {};
    const step = {heal: false, ranged: false, attack: false, move: false};
    if (v.hurt && v.canHeal) step.heal = true;
    if (v.hostileRange != null && v.hostileRange <= 3 && v.canRanged) step.ranged = true;
    else if (v.hostileRange != null && v.hostileRange <= 1 && v.canAttack) step.attack = true;
    else if (!step.heal && v.hostileRange != null && v.canHeal) step.heal = true;
    return step;
}

// One log line per wave decision change per op/destination, so a held,
// shrunk or launched wave is visible in the console without a line per tick.
const waveSeen = Object.create(null);
let waveChanges = 0;
let waveLog = [];

function noteWave(operation, dest, info) {
    if (!operation || !dest) return false;
    const v = info || {};
    const sig = String(v.mode || '') + '|' + (v.queue === undefined ? '' : String(v.queue))
        + '|' + (v.waitFor || 0) + '|' + String(v.reason || '');
    const key = operation + ':' + dest;
    if (waveSeen[key] === sig) return false;
    waveSeen[key] = sig;
    waveChanges++;
    const now = typeof Game !== 'undefined' ? Game.time : 0;
    waveLog.push({t: now, op: operation, dest: dest, sig: sig});
    if (waveLog.length > 20) waveLog.shift();
    if (typeof log !== 'undefined' && log && log.a) {
        log.a(`${operation} ${dest} wave ${sig} (squads ${squads()}/${SQUAD_CAP})`, 'MILITARY WAVE:');
    }
    return true;
}

function stats() {
    const g = currentGate();
    return {
        budget: g.budget,
        used: g.used,
        gated: g.gated ? 1 : 0,
        squads: g.squads,
        // Informational: these used to gate waves and must not again.
        bucketLow: g.bucketLow ? 1 : 0,
        cpuHot: g.cpuHot ? 1 : 0,
        overCpu: g.overCpu ? 1 : 0,
        waveChanges: waveChanges,
    };
}

function reset() {
    samples.length = 0;
    phaseTick = -1;
    gateTick = -1;
    gateCache = null;
    tally = null;
    for (const k in waveSeen) delete waveSeen[k];
    waveChanges = 0;
    waveLog = [];
}

module.exports = {
    SHARE: SHARE,
    SQUAD_CAP: SQUAD_CAP,
    WINDOW: WINDOW,
    BUCKET_MIN: BUCKET_MIN,
    CPU_RATIO: CPU_RATIO,
    WAVE_CAP: WAVE_CAP,
    cpuBudget: cpuBudget,
    readLimit: readLimit,
    assess: assess,
    escalationBlocked: escalationBlocked,
    average: average,
    noteUsed: noteUsed,
    notePhase: notePhase,
    beginTick: beginTick,
    noteSquad: noteSquad,
    opCounts: opCounts,
    squads: squads,
    blocked: blocked,
    holdFreshWave: holdFreshWave,
    cappedWait: cappedWait,
    strongholdDecision: strongholdDecision,
    borderDecision: borderDecision,
    releaseForming: releaseForming,
    orphanAction: orphanAction,
    parkedStep: parkedStep,
    stats: stats,
    noteWave: noteWave,
    waveLog: () => waveLog.slice(),
    reset: reset,
};
