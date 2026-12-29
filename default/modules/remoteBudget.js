/*
 * Empire remote pick under a fixed CPU budget.
 *
 * About every 1000 ticks, assigned remotes are ranked by blended
 * energy per CPU (pre-harvest estimate, mixed with the remoteCpu window
 * as it fills). refresh() is invoked every tick from main, but collectRows
 * and the autoprune applyNetDecision only run on that interval (or when
 * the bucket first goes low). The estimator itself is heap-TTL'd at 250
 * ticks. The best fill REMOTE_BUDGET_SHARE of the account limit
 * (a smaller share while the bucket is under 7000). A room already held
 * stays ahead of a slightly better new one so the set does not swap every
 * pass. The best room that did not fit becomes yieldPerCPU for harvester
 * and hauler size.
 *
 * Every remote uses the same math: exit neighbors and source-keeper rooms
 * included. A candidate is admitted only when expected net energy per CPU
 * is at least ENERGY_PER_CPU_FLOOR (1.5). It is dropped below that floor
 * and re-admitted at ENERGY_PER_CPU_RESTORE (2.0). Memory._cpuDrop stays
 * the reactive backstop. room cpuOverage is not an admission gate; it is
 * only the emergency kill switch (40/80 with a low bucket).
 *
 * Ranking is per colony. Eligible remotes (held, exit neighbors, SK out to
 * 2 hops, sector centre as an add-on of its SK parent) sort by blended epc.
 * A held room keeps a HOLD_SLACK / HYSTERESIS boost so the set does not
 * flip-flop. The colony allowance is the empire budget split across owned
 * rooms, plus spawn-time and room caps — not a per-room cpuOverage share.
 *
 * A second veto uses the same 1500-tick sample. Net energy is energy
 * delivered home minus spawn, haul, and defense. With no delivery sample
 * it is harvest minus ground decay minus those costs. A full sample under
 * 0 drops the remote.
 * It comes back only when a later full sample is at or above NET_RESTORE.
 * A parked keeper room queues no SKAttacker: the guard is admission of
 * an economic remote, not a combat decision. Defense of owned rooms is
 * untouched. Memory._netPark[room] = {probe, reset, floor, reason}.
 * Memory._skLife[room] = {state, staffingSince, firstHarvestTick,
 * windowStart, parkReason, guard} is the keeper remote state machine:
 * candidate -> staffing (guard + miners; haulers once a miner covers) -> measured
 * -> kept | parked. The budget window starts at firstHarvestTick, the
 * first tick a harvester works a source with the guard on site. Before
 * that the room is staffing and is not judged. A staffing timeout parks
 * with reason `staff` (not floor) so the next probe is one fair trial.
 *
 * A remote that has a full empty negative window and no harvester is
 * judged like a measured one (dead): reserver/hauler/guard cost with no
 * delivery. Keepers use that path only after firstHarvestTick; the
 * staffing ramp is judged separately. One blocked for IDLE_BLOCKED_PASSES
 * consecutive budget passes with no harvester is parked with the floor
 * flag so dropUnchosen removes it.
 *
 * An energy-per-CPU floor (remoteCpu.ENERGY_PER_CPU_FLOOR, 1.5) parks any
 * remote whose blended figure is under it, estimate or measured, once the
 * window is mature. A room with a prior actual-versus-estimate snapshot
 * also needs FLOOR_STREAK_PARK consecutive samples and drift above
 * DRIFT_PARK; a room with no prior snapshot parks on its first sample. It
 * returns only at ENERGY_PER_CPU_RESTORE (2.0). A floor hold is marked
 * floor:1, so dropUnchosen drops that remote through dropRemoteFromColony
 * and the remoteMining prune does not re-keep it.
 *
 * Re-admission of a parked normal remote is judged on the estimate scored as
 * reserved (remoteEstimate.inputsOf). The trial then runs on the actual
 * reservation state once the probe arms, so a wrong reserved assumption
 * costs at most one staffed window before FLOOR_STREAK_PARK / DRIFT_PARK
 * apply again.
 */

// One energy-per-CPU floor, owned by remoteCpu. remoteCpu has no requires,
// so this does not create a load cycle. Under Node the harness loads files by
// path, so the name lookup can fail. The fallback matches remoteCpu's values
// (the harness asserts they agree).
let ENERGY_PER_CPU_FLOOR = 1.5;
let ENERGY_PER_CPU_RESTORE = 2.0;
try {
    const cpuFloor = require('remoteCpu');
    ENERGY_PER_CPU_FLOOR = cpuFloor.ENERGY_PER_CPU_FLOOR;
    ENERGY_PER_CPU_RESTORE = cpuFloor.ENERGY_PER_CPU_RESTORE;
} catch (e) { /* node test harness: remoteCpu is not resolvable by name */
}
const INTERVAL = 1000;
const BUDGET_SHARE = 0.35;
// Same bucket line as the military gate. A low bucket shrinks the share
// on the next pick, and immediately if the last pick was at the full share.
const LOW_BUCKET = 7000;
const LOW_BUCKET_SHARE = 0.2;
const HYSTERESIS = 0.15;
const HOLD_SLACK = 1.15;
const DEFAULT_CPU = 1.2;
const MIN_SAMPLE = 1500;
const SIZING_YIELD_SEED = 12;
// A parked remote is staffed again only after a full sample clears this
// many energy per tick. Zero would flap on a single quiet bucket.
const NET_RESTORE = 2;
// A live window blends into the estimate only once hauling has caught up
// with harvest: haul have/need at or above this ratio.
const MATURE_HAUL_RATIO = 0.8;
// A floor park needs this many consecutive mature full windows under the
// floor, and an actual-versus-estimate drift above DRIFT_PARK.
const FLOOR_STREAK_PARK = 2;
const DRIFT_PARK = 0.3;

// Re-admission of a parked remote never reads its residual live window (a
// parked room keeps a tiny-CPU, negative-net window that can never reach
// restore, so the hold would renew forever). It reads the current unblended
// pre-harvest estimate corrected by the last ACTIVE staffed window's
// actual/estimate ratio, faded toward 1.0 as the sample ages:
//   decay = 0.5 ^ (age / CORRECTION_HALF_LIFE)
//   usedRatio = 1 + (rawRatio - 1) * decay
// The snapshot lives with the hold state, at Memory._netPark._act[room]
// = {an, ac, en, ec, t}: actual net / CPU, the estimate net / CPU used as the
// ratio denominators, and the sample tick. Keeper and normal remotes use the
// same line.
const CORRECTION_HALF_LIFE = 20000;
const SNAP_KEY = '_act';
const RATIO_DEN = 0.5;
const NET_RATIO_MIN = -4;
const NET_RATIO_MAX = 4;
const CPU_RATIO_MIN = 0.25;
const CPU_RATIO_MAX = 4;

function ratioOf(actual, est, lo, hi) {
    const a = +actual || 0;
    const e = +est || 0;
    const den = e > RATIO_DEN ? e : RATIO_DEN;
    const r = a / den;
    if (r < lo) return lo;
    if (r > hi) return hi;
    return r;
}

/**
 * Pure. `est` is the unblended pre-harvest {net, cpu, epc}. `snap` is the
 * active snapshot or null (no snapshot: ratios are 1, the raw estimate).
 */
function correctedEstimate(est, snap, now) {
    const e = est || {};
    const net = +e.net || 0;
    const cpu = +e.cpu || 0;
    const base = e.epc != null ? (+e.epc || 0) : (cpu > 0 ? net / cpu : 0);
    if (!snap || typeof snap.t !== 'number') {
        return {net: net, cpu: cpu, epc: base, ratioNet: 1, ratioCpu: 1, decay: 0};
    }
    const age = Math.max(0, (+now || 0) - snap.t);
    const decay = Math.pow(0.5, age / CORRECTION_HALF_LIFE);
    const rawNet = ratioOf(snap.an, snap.en, NET_RATIO_MIN, NET_RATIO_MAX);
    const rawCpu = ratioOf(snap.ac, snap.ec, CPU_RATIO_MIN, CPU_RATIO_MAX);
    const usedNet = 1 + (rawNet - 1) * decay;
    const usedCpu = 1 + (rawCpu - 1) * decay;
    const cNet = net * usedNet;
    const cCpu = cpu * usedCpu;
    return {
        net: cNet,
        cpu: cCpu,
        epc: cCpu > 0 ? cNet / cCpu : base,
        ratioNet: usedNet,
        ratioCpu: usedCpu,
        decay: decay,
    };
}

function snapOf(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._netPark) return null;
    const bag = Memory._netPark[SNAP_KEY];
    return (bag && bag[roomName]) || null;
}

function round3(v) {
    return Math.round((+v || 0) * 1000) / 1000;
}

/**
 * Actual/estimate ratios from the last active snapshot, for the stats segment.
 * Null when the room has no snapshot. Reads the heap only; never calls the estimator.
 */
function driftFor(roomName) {
    const snap = snapOf(roomName);
    if (!snap) return null;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return {
        net: round3(ratioOf(snap.an, snap.en, NET_RATIO_MIN, NET_RATIO_MAX)),
        cpu: round3(ratioOf(snap.ac, snap.ec, CPU_RATIO_MIN, CPU_RATIO_MAX)),
        age: Math.max(0, now - (+snap.t || 0)),
    };
}

function writeSnap(roomName, snap) {
    if (!roomName || !snap || typeof Memory === 'undefined') return;
    if (!Memory._netPark) Memory._netPark = {};
    if (!Memory._netPark[SNAP_KEY]) Memory._netPark[SNAP_KEY] = {};
    Memory._netPark[SNAP_KEY][roomName] = {
        an: round3(snap.an),
        ac: round3(snap.ac),
        en: round3(snap.en),
        ec: round3(snap.ec),
        t: snap.t,
    };
}

/**
 * Record an ACTIVE sample: a full window taken while the room was staffed,
 * not parked and not under a CPU drop. Never called for a parked residual.
 */
function noteActive(roomName, stat, mix, now) {
    if (!roomName || !stat || !mix) return;
    if (mix.estNet == null || mix.estCpu == null) return;
    if (!(stat.cpu > 0.01)) return;
    writeSnap(roomName, {an: stat.net, ac: stat.cpu, en: mix.estNet, ec: mix.estCpu, t: now});
}

/** A hold that is not an armed probe. An armed probe (reset 1, due) is staffed on trial. */
function holdParked(hold, now) {
    if (!hold) return false;
    return !(hold.reset && hold.probe <= now);
}

/**
 * Max relative actual/estimate deviation from the _act snapshot. Null when
 * there is no snapshot: nothing to compare against, so the measured window
 * is the only evidence.
 */
function driftOf(roomName) {
    const snap = snapOf(roomName);
    if (!snap) return null;
    const dNet = Math.abs(ratioOf(snap.an, snap.en, NET_RATIO_MIN, NET_RATIO_MAX) - 1);
    const dCpu = Math.abs(ratioOf(snap.ac, snap.ec, CPU_RATIO_MIN, CPU_RATIO_MAX) - 1);
    return dNet > dCpu ? dNet : dCpu;
}

/** Consecutive floor-evidence count. Memory._floorStreak[room] = n. */
function streakOf(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._floorStreak) return 0;
    return +Memory._floorStreak[roomName] || 0;
}

function writeStreak(roomName, n) {
    if (!roomName || typeof Memory === 'undefined') return;
    if (!(n > 0)) {
        if (Memory._floorStreak) {
            delete Memory._floorStreak[roomName];
            if (!Object.keys(Memory._floorStreak).length) delete Memory._floorStreak;
        }
        return;
    }
    if (!Memory._floorStreak) Memory._floorStreak = {};
    Memory._floorStreak[roomName] = n;
}

/**
 * One floor evidence sample. Park needs FLOOR_STREAK_PARK consecutive
 * samples and drift above DRIFT_PARK. The caller resets the streak on any
 * non-evidence pass. With no snapshot (drift null) there is no estimate to
 * doubt the measured window against, so it parks on its own.
 */
function floorVerdict(prevStreak, drift) {
    if (drift == null) return {streak: 0, park: true};
    const streak = (prevStreak > 0 ? prevStreak : 0) + 1;
    return {streak: streak, park: streak >= FLOOR_STREAK_PARK && (+drift || 0) > DRIFT_PARK};
}

// The estimator module is looked up by name on each call. The engine's own
// require cache makes this cheap, and nothing is pinned in module scope, so a
// stubbed or reloaded module is always seen.
function estimator() {
    return require('remoteEstimate');
}

// Optional modules are looked up by name on each call (the engine caches the
// compiled module). A failed lookup returns null and is retried on the next
// call. Nothing is held in module scope, so a stubbed or reloaded module is
// always the one that is seen.
function loadOptional(name) {
    try {
        return require(name) || null;
    } catch (e) {
        return null;
    }
}

// Same default as tools.misc DEFAULT_CPU_LIMIT. Used only when tools.misc
// cannot be resolved by name (node harness).
const FALLBACK_CPU_LIMIT = 20;

// Shared CPU-share helper from tools.misc. The local formula is only a
// fallback for harnesses where tools.misc cannot be resolved by name.
function cpuShare(limit, ratio) {
    const tools = loadOptional('tools.misc');
    if (tools && tools.cpuShare) return tools.cpuShare(limit, ratio);
    const lim = limit > 0 ? limit : FALLBACK_CPU_LIMIT;
    return Math.round(lim * ratio * 10) / 10;
}

function cachedEstimate(roomName) {
    try {
        return estimator().cached(roomName);
    } catch (e) {
        return null;
    }
}

// Per-tick memo of the corrected re-admit verdict. admit() runs for every
// source of a parked room on each remote pass. The memo is keyed on the hold,
// snapshot and estimate it was computed from, so any write is a miss.
const readmitMemo = {tick: -1, rooms: Object.create(null)};

/**
 * False while a parked room's corrected estimate is still under restore.
 * Rooms that are not parked, or have no estimate to judge, pass.
 */
function readmitOk(roomName, row) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const hold = holdOf(roomName);
    if (!holdParked(hold, now)) return true;
    const est = row || cachedEstimate(roomName);
    if (!est) return true;
    const snap = snapOf(roomName);
    if (readmitMemo.tick !== now) {
        readmitMemo.tick = now;
        readmitMemo.rooms = Object.create(null);
    }
    const hit = readmitMemo.rooms[roomName];
    if (hit && hit.hold === hold && hit.snap === snap && hit.est === est
        && hit.net === est.net && hit.cpu === est.cpu && hit.epc === est.epc) {
        return hit.ok;
    }
    const ok = correctedEstimate(est, snap, now).epc >= ENERGY_PER_CPU_RESTORE;
    readmitMemo.rooms[roomName] = {hold: hold, snap: snap, est: est, net: est.net, cpu: est.cpu, epc: est.epc, ok: ok};
    return ok;
}

function netEnergy(parts) {
    const p = parts || {};
    const cost = (+p.spawn || 0) + (+p.haul || 0) + (+p.defense || 0);
    if (p.delivered != null) return (+p.delivered || 0) - cost;
    return (+p.energyIn || 0) - (+p.decay || 0) - cost;
}

/**
 * wasOut stays out until net reaches the restore line. A fresh remote
 * drops only on a full sample that is strictly negative. Exit neighbors
 * and keeper rooms use the same line as every other remote.
 */
function netVeto(wasOut, net, opts) {
    const o = opts || {};
    if (!o.measured) return !!wasOut;
    const line = wasOut ? (o.restore != null ? o.restore : NET_RESTORE) : 0;
    return (+net || 0) < line;
}

/**
 * Energy-per-CPU floor for any remote. Blended epc (estimate, or estimate
 * mixed with a live window) under ENERGY_PER_CPU_FLOOR parks it. A parked
 * remote needs ENERGY_PER_CPU_RESTORE to come back. A probe that has not
 * yet produced a sample is not judged on the estimate, so the room can
 * actually run. epc null means there is no number to judge.
 */
function floorBelow(wasOut, opts) {
    const o = opts || {};
    if (o.probing && !o.measured) return false;
    if (o.epc == null) return false;
    const line = wasOut ? ENERGY_PER_CPU_RESTORE : ENERGY_PER_CPU_FLOOR;
    return (+o.epc || 0) < line;
}

// A remote with no staffed harvester is dead, not merely unmeasured,
// when a full window delivered less than this many energy per tick and the
// net is negative. Such a window is judged like a measured one.
const DEAD_DELIVERED = 0.5;
// Budget passes (about INTERVAL ticks each) a keeper remote may stay blocked
// by a CPU drop with no staffed harvester before it is parked and dropped.
// Consecutive budget passes only; a gap of more than two INTERVALs resets the count (see idlePassesOf).
const IDLE_BLOCKED_PASSES = 3;
// SKAttacker is 50 parts. Staffing timeout is 2 * (that spawn + the walk)
// so a room that never reaches first harvest is a staffing failure, not a
// floor park on the guard-only ramp.
const SK_GUARD_SPAWN = 150;
const SK_STAFF_TRAVEL_DEFAULT = 150;
// With no guard alive yet, the room is still waiting on a 4410-energy body to
// be funded and built. The staffing timeout stretches by this factor until a
// guard exists, so a slow build is not read as a staffing failure.
const SK_GUARD_BUILD_FACTOR = 3;
const SK_STATES = {candidate: 'candidate', staffing: 'staffing', measured: 'measured', kept: 'kept', parked: 'parked'};

function netStaff(wasOut, net, opts) {
    const o = opts || {};
    if (o.probing) return true;
    if (!o.measured) return !wasOut;
    return !netVeto(wasOut, net, o);
}

/**
 * One remote, one budget pass. held is null or {probe, reset}. A probe
 * that has come due resets the sample so the old negative window cannot
 * veto the remote again before it has run.
 *
 * Remotes are not left out when they die. row.dead (no staffed harvester
 * and a full, empty, negative window) is judged like a measured window
 * and parked with the floor flag. While a CPU drop blocks the room,
 * row.keeper && row.unstaffed counts consecutive passes (row.heldPasses
 * in, result.passes out); after IDLE_BLOCKED_PASSES the room is parked
 * with the floor flag so dropUnchosen removes it.
 *
 * row.staffing is a keeper that has not yet reached firstHarvestTick. That
 * ramp is not judged. A full empty negative window, or staffingSince plus
 * staffTimeout with no harvest, parks with reason `staff` (not floor) so
 * the next probe is one fair staffed sample. Direct callers that omit
 * staffing keep the previous dead/floor behaviour.
 */
function applyNetDecision(held, row, now) {
    const o = row || {};
    const probe = held && held.probe;
    let reset = held && held.reset ? 1 : 0;
    if (o.blocked) {
        // Drop active: the sample is not evidence. Defer the probe, keep any
        // hold, and clear the window so the next clean sample starts after the
        // drop. A dropped-period sample never renews the veto.
        // A keeper remote with no staffed harvester that stays blocked for
        // IDLE_BLOCKED_PASSES consecutive passes is dead, not paused. It is
        // parked with the floor flag so dropUnchosen removes it, and its probe
        // is a full MIN_SAMPLE away. The caller persists the returned passes.
        const idle = !!(o.keeper && o.unstaffed);
        const passes = idle ? (o.heldPasses > 0 ? o.heldPasses : 0) + 1 : 0;
        const dead = passes >= IDLE_BLOCKED_PASSES;
        if (!held && !dead) return {veto: false, hold: null, resetWindow: true, passes: passes};
        const deferred = {probe: dead ? now + MIN_SAMPLE : now + 1, reset: 0};
        if ((held && held.floor) || dead) {
            deferred.floor = 1;
            deferred.reason = 'floor';
        }
        return {veto: true, hold: deferred, resetWindow: true, passes: dead ? 0 : passes, park: dead};
    }
    // Measured bad performance overrides any estimate. A full staffed window
    // with net <= 0 or energy per CPU under the floor parks the remote now.
    if (o.hardFail) {
        const v = floorVerdict(o.streak, o.drift);
        if (!v.park) return {veto: !!held, hold: held || null, resetWindow: true, streak: v.streak};
        const hard = {probe: now + MIN_SAMPLE, reset: 0, floor: 1, reason: 'floor'};
        return {veto: true, hold: hard, resetWindow: true, streak: 0, park: true};
    }
    // A parked room's residual window is ignored entirely (o.net / o.epc /
    // o.measured are not read). Its decision comes from the corrected
    // pre-harvest estimate: good at the probe arms a staffed trial, bad keeps
    // the hold for another full window so the correction can fade.
    if (held && o.parked && o.corrected) {
        const pending = {probe: probe, reset: held.reset ? 1 : 0};
        if (held.floor) pending.floor = 1;
        if (!(probe <= now)) return {veto: true, hold: pending, resetWindow: false};
        if ((+o.corrected.epc || 0) >= ENERGY_PER_CPU_RESTORE) {
            return {veto: false, hold: {probe: probe, reset: 1}, resetWindow: true};
        }
        return {veto: true, hold: {probe: now + MIN_SAMPLE, reset: 0, floor: 1}, resetWindow: false, park: true};
    }
    const probing = !!(held && probe <= now);
    let resetWindow = false;
    if (probing && !reset) {
        resetWindow = true;
        reset = 1;
    }
    if (o.staffing) {
        // Guard-only / pre-harvest ramp. A due probe starts a new trial and
        // does not time out on the same tick. A full empty negative window,
        // or the measured spawn+walk bound, is a staffing failure.
        const since = o.staffingSince > 0 ? o.staffingSince : now;
        const timeout = o.staffTimeout > 0 ? o.staffTimeout : 0;
        const waited = now - since;
        const idleNet = o.windowNet != null ? o.windowNet : o.net;
        const idleFull = (o.windowTicks >= MIN_SAMPLE)
            && (+o.delivered || 0) < DEAD_DELIVERED && (+idleNet || 0) < 0;
        const timedOut = timeout && waited >= timeout;
        if ((idleFull || timedOut) && !probing) {
            return {
                veto: true,
                hold: {probe: now + MIN_SAMPLE, reset: 0, reason: 'staff'},
                resetWindow: true,
                parkReason: 'staff',
                park: true,
            };
        }
        const next = held ? {probe: probe, reset: reset} : null;
        return {veto: false, hold: next, resetWindow: resetWindow};
    }
    const measured = !!(o.measured && !resetWindow);
    const net = +o.net || 0;
    const staff = netStaff(!!held, net, {
        measured: measured,
        keeper: !!o.keeper,
        probing: probing && !measured,
        restore: o.restore,
    });
    // Energy-per-CPU floor. Blended epc (estimate or live window) for any
    // remote, neighbors and keepers included. A probe is not judged until
    // it has a sample (floorBelow).
    const low = floorBelow(!!held, {
        measured: measured,
        epc: o.epc,
        probing: probing && !measured,
        keeper: o.keeper,
    });
    // Floor evidence needs a mature measured window. An immature or
    // estimate-only low figure keeps the room out of the set without parking.
    // A caller that does not report maturity (o.mature undefined) is not gated.
    if (low && o.mature === false) return {veto: true, hold: held || null, resetWindow: false, streak: 0};
    if (low && staff) {
        const v = floorVerdict(o.streak, o.drift);
        if (!v.park) return {veto: true, hold: held || null, resetWindow: false, streak: v.streak};
        return {
            veto: true,
            hold: {probe: now + MIN_SAMPLE, reset: 0, floor: 1, reason: 'floor'},
            park: true,
            resetWindow: false,
            streak: 0,
        };
    }
    if (!staff) {
        const renew = !held || (probing && measured);
        const next = renew ? {probe: now + MIN_SAMPLE, reset: 0} : {probe: probe, reset: reset};
        // A dead window (measured here only after a probe reset has
        // been ruled out above) is parked with the floor flag too.
        if (low || (o.dead && measured) || (!renew && held && held.floor)) {
            next.floor = 1;
            next.reason = 'floor';
        }
        return {veto: true, hold: next, resetWindow: false, park: true};
    }
    if (held && measured && !netVeto(true, net, {measured: true, restore: o.restore})) {
        return {veto: false, hold: null, resetWindow: false};
    }
    if (held && !measured) {
        return {veto: false, hold: {probe: probe, reset: reset}, resetWindow: resetWindow};
    }
    return {veto: false, hold: null, resetWindow: false};
}

function empireBudget(limit, bucket) {
    let share = BUDGET_SHARE;
    if (bucket != null && bucket < LOW_BUCKET) share = LOW_BUCKET_SHARE;
    return cpuShare(limit, share);
}

function skipKind(item, have, rest, boost) {
    let worst = null;
    for (let i = 0; i < rest.length; i++) {
        const row = rest[i];
        if (!have[row.room] || row.addon) continue;
        if (!worst || row.epc < worst.epc) worst = row;
    }
    if (worst && item.epc > worst.epc && item.epc <= worst.epc * boost) return 'hysteresis';
    return 'allowance';
}

/**
 * Greedy fill. `rows` are {room, cpu, energyPerCpu, measured, held}.
 * Held rooms outrank a new room inside the hysteresis band. Unmeasured held
 * rooms stay while the set is inside holdSlack. Estimated (not yet measured)
 * rooms compete on their estimate. yieldPerCPU is the best room that did
 * not fit, or 0 when every scored room fit.
 *
 * Optional roomCap / sourceCap are the colony allowance. A sector-centre
 * add-on (row.addon, parent = SK room) rides with its parent and does not
 * take a room slot. Skip reasons: floor / allowance / hysteresis / safety.
 */
function selectRows(rows, budget, opts) {
    const o = opts || {};
    const hyst = o.hysteresis != null ? o.hysteresis : HYSTERESIS;
    const boost = 1 + hyst;
    const slack = (o.holdSlack > 0 ? o.holdSlack : HOLD_SLACK) * budget;
    const defaultCpu = o.defaultCpu > 0 ? o.defaultCpu : DEFAULT_CPU;
    const roomCap = o.roomCap > 0 ? o.roomCap : 0;
    const sourceCap = o.sourceCap > 0 ? o.sourceCap : 0;
    const skip = Object.create(null);
    const estEpc = Object.create(null);
    const rest = [];
    const list = rows || [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || !row.room) continue;
        const epc = +row.energyPerCpu || 0;
        estEpc[row.room] = epc;
        const dropHeld = cpuDropHeld(row.room);
        if (row.veto || dropHeld) {
            skip[row.room] = row.vetoReason || (dropHeld ? 'cpu' : 'floor');
            continue;
        }
        const measured = !!row.measured && row.cpu > 0;
        const cpu = row.cpu > 0 ? row.cpu : defaultCpu;
        rest.push({
            room: row.room,
            cpu: cpu,
            epc: epc,
            sources: row.sources > 0 ? row.sources : 1,
            measured: measured,
            held: !!row.held,
            addon: !!row.addon,
            parent: row.parent || null,
            rank: epc * (row.held && epc > 0 ? boost : 1),
        });
    }
    rest.sort(function (a, b) { return b.rank - a.rank; });
    const chosen = [];
    const have = Object.create(null);
    let used = 0;
    let usedRooms = 0;
    let usedSources = 0;
    let marginal = 0;
    let closed = false;

    function fits(item, cpuCeil) {
        if (item.addon) {
            if (!item.parent || !have[item.parent]) return false;
            return used + item.cpu <= cpuCeil;
        }
        if (used + item.cpu > cpuCeil) return false;
        if (roomCap && usedRooms >= roomCap) return false;
        if (sourceCap && usedSources + item.sources > sourceCap) return false;
        return true;
    }

    function take(item) {
        have[item.room] = 1;
        chosen.push(item.room);
        used += item.cpu;
        if (!item.addon) usedRooms++;
        usedSources += item.sources;
        if (!item.held) {
            admitted.push({
                room: item.room,
                epc: item.epc,
                cpu: item.cpu,
                sources: item.sources,
                addon: item.addon,
            });
        }
    }

    const admitted = [];

    const addons = [];
    for (let i = 0; i < rest.length; i++) {
        const item = rest[i];
        if (have[item.room]) continue;
        if (item.addon) {
            addons.push(item);
            continue;
        }
        const ceil = (!item.measured && item.held) ? slack : budget;
        if (fits(item, ceil)) {
            take(item);
            continue;
        }
        closed = true;
        skip[item.room] = skipKind(item, have, rest, boost);
        if (item.epc > marginal) marginal = item.epc;
    }
    for (let i = 0; i < addons.length; i++) {
        const item = addons[i];
        if (have[item.room]) continue;
        if (fits(item, budget)) {
            take(item);
            continue;
        }
        skip[item.room] = item.parent && have[item.parent] ? 'allowance' : 'allowance';
    }

    // A swap is decided from the final set only: a held room that did not make
    // it, paired with the first newly admitted room (never an add-on) that
    // outranks it by the hysteresis and is not already paired. Needs a colony.
    const swaps = [];
    if (o.colony) {
        const paired = Object.create(null);
        for (let i = 0; i < rest.length; i++) {
            const drop = rest[i];
            if (!drop.held || drop.addon || have[drop.room]) continue;
            for (let j = 0; j < admitted.length; j++) {
                const add = admitted[j];
                if (add.addon || paired[add.room]) continue;
                if (!(add.epc > drop.epc * boost)) continue;
                paired[add.room] = 1;
                swaps.push({
                    colony: o.colony,
                    drop: drop.room,
                    add: add.room,
                    dropEpc: drop.epc,
                    addEpc: add.epc,
                });
                break;
            }
        }
    }

    return {
        rooms: chosen,
        used: used,
        budget: budget,
        yieldPerCPU: closed && marginal > 0 ? marginal : 0,
        closed: closed,
        skip: skip,
        estEpc: estEpc,
        swaps: swaps,
    };
}

function logSwap(swap) {
    if (!swap || typeof log === 'undefined' || !log || !log.a) return;
    const link = typeof roomLink === 'function' ? roomLink : function (n) { return n; };
    log.a(link(swap.colony) + ' remote swap ' + link(swap.drop) + ' -> ' + link(swap.add)
        + ' epc ' + round1(swap.addEpc) + '/' + round1(swap.dropEpc), 'REMOTE');
}

function read() {
    if (typeof Memory === 'undefined' || !Memory._remoteBudget) return null;
    return Memory._remoteBudget;
}

function round1(v) {
    return Math.round((+v || 0) * 10) / 10;
}

function accountHot() {
    try {
        const cpu = loadOptional('remoteCpu');
        return cpu ? !!cpu.underPressure() : false;
    } catch (e) {
        return false;
    }
}

function yieldPerCpu() {
    const saved = read();
    if (saved && saved.yieldPerCPU > 0) return saved.yieldPerCPU;
    if (accountHot()) return SIZING_YIELD_SEED;
    return 0;
}

/**
 * No live remoteHarvester, a full tick window, almost nothing delivered
 * and a negative net. energyTicks is not required: a room that delivers
 * nothing never accumulates them. Keepers still need firstHarvestTick at
 * the call site so a guard-only ramp uses the staffing timeout instead.
 */
function deadWindow(stat, full, staffed, keeper) {
    if (staffed || !full || !stat) return false;
    return (+stat.delivered || 0) < DEAD_DELIVERED && (+stat.net || 0) < 0;
}

/**
 * True when a keeper's measured window, which starts at firstHarvestTick,
 * has a full MIN_SAMPLE. Guard-only ticks before harvest do not count.
 */
function skWindowReady(firstHarvestTick, now, ticks) {
    if (!(firstHarvestTick > 0)) return false;
    if (!(now - firstHarvestTick >= MIN_SAMPLE)) return false;
    if (ticks != null && ticks < MIN_SAMPLE) return false;
    return true;
}

function skLifeOf(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._skLife) return null;
    return Memory._skLife[roomName] || null;
}

function writeSkLife(roomName, life) {
    if (!roomName || typeof Memory === 'undefined') return;
    if (!life) {
        if (Memory._skLife) delete Memory._skLife[roomName];
        if (Memory._skLife && !Object.keys(Memory._skLife).length) delete Memory._skLife;
        return;
    }
    if (!Memory._skLife) Memory._skLife = {};
    const row = {};
    if (life.state) row.state = life.state;
    if (life.staffingSince > 0) row.staffingSince = life.staffingSince;
    if (life.firstHarvestTick > 0) row.firstHarvestTick = life.firstHarvestTick;
    if (life.windowStart > 0) row.windowStart = life.windowStart;
    if (life.parkReason) row.parkReason = life.parkReason;
    if (life.guard) row.guard = life.guard;
    if (life.guardSince > 0) row.guardSince = life.guardSince;
    if (life.parkSample) row.parkSample = life.parkSample;
    if (life.removedAt > 0) row.removedAt = life.removedAt;
    if (life.removedSample) row.removedSample = life.removedSample;
    Memory._skLife[roomName] = row;
}

function skState(roomName) {
    const life = skLifeOf(roomName);
    if (life && life.state) return life.state;
    if (netHeld(roomName)) return SK_STATES.parked;
    return SK_STATES.candidate;
}

/** 2 * (SKAttacker spawn + walk). Measured travel wins; else hops or default. */
function skStaffTimeout(remoteName, colonyName) {
    let travel = SK_STAFF_TRAVEL_DEFAULT;
    try {
        const mining = loadOptional('remoteMining');
        const measured = mining.skMeasuredTravel && mining.skMeasuredTravel(remoteName);
        if (measured > 0) travel = measured;
        else if (mining.skRouteHops && colonyName) {
            const hops = mining.skRouteHops(colonyName, remoteName);
            if (hops > 0) travel = hops * 50 + 50;
        }
    } catch (e) { /* harnesses may omit remoteMining */
    }
    return 2 * (SK_GUARD_SPAWN + travel);
}

/**
 * Staffing clock for a keeper remote. The clock starts at the guard's first
 * sighting when that is later than the room paper, so the time spent funding
 * and building the guard does not count against the miners. With no guard
 * alive the timeout is stretched by SK_GUARD_BUILD_FACTOR.
 */
function skStaffClock(life, guardAlive, timeout) {
    const l = life || {};
    const base = l.staffingSince > 0 ? l.staffingSince : 0;
    const since = l.guardSince > base ? l.guardSince : base;
    return {since: since, timeout: guardAlive ? timeout : timeout * SK_GUARD_BUILD_FACTOR};
}

function beginStaffing(roomName, now) {
    if (!roomName) return null;
    const at = now || ((typeof Game !== 'undefined' && Game.time) || 0);
    const life = skLifeOf(roomName) || {};
    if (life.firstHarvestTick) return life;
    if (life.staffingSince) return life;
    life.state = SK_STATES.staffing;
    life.staffingSince = at;
    delete life.parkReason;
    writeSkLife(roomName, life);
    return life;
}

function startProbeTrial(roomName, now) {
    if (!roomName) return;
    const at = now || ((typeof Game !== 'undefined' && Game.time) || 0);
    const prev = skLifeOf(roomName) || {};
    writeSkLife(roomName, {
        state: SK_STATES.staffing,
        staffingSince: at,
        guard: prev.guard,
        guardSince: prev.guardSince,
        parkSample: prev.parkSample,
    });
}

/**
 * First tick a harvester works a source with the guard on site. Resets the
 * remoteCpu window so the judge never scores a guard-only ramp as dead.
 */
function noteSkHarvest(roomName, now) {
    if (!roomName) return 0;
    const at = now || ((typeof Game !== 'undefined' && Game.time) || 0);
    const life = skLifeOf(roomName) || {};
    if (life.firstHarvestTick > 0) return life.firstHarvestTick;
    life.firstHarvestTick = at;
    life.windowStart = at;
    life.state = SK_STATES.measured;
    if (!life.staffingSince) life.staffingSince = at;
    writeSkLife(roomName, life);
    try {
        const cpuMod = loadOptional('remoteCpu');
        if (cpuMod && cpuMod.resetWindow) cpuMod.resetWindow(roomName);
    } catch (e) { /* optional */
    }
    return at;
}

function setSkGuardName(roomName, guardName) {
    if (!roomName) return;
    const life = skLifeOf(roomName) || {};
    if (life.guard === guardName) return;
    if (!guardName) {
        if (!life.guard) return;
        delete life.guard;
        writeSkLife(roomName, life);
        return;
    }
    life.guard = guardName;
    life.guardSince = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!life.state) life.state = SK_STATES.staffing;
    writeSkLife(roomName, life);
}

function sampleNum(v) {
    return v == null ? null : round3(v);
}

/**
 * Decision inputs captured at park time, so a later reader can see why the
 * remote was parked without re-running the estimator.
 */
function parkSampleOf(fields) {
    const s = fields || {};
    return {
        tick: s.tick || 0,
        reason: s.reason || null,
        epc: sampleNum(s.epc),
        estEpc: sampleNum(s.estEpc),
        net: sampleNum(s.net),
        cpu: sampleNum(s.cpu),
        delivered: sampleNum(s.delivered),
        haulRatio: sampleNum(s.haulRatio),
        measured: !!s.measured,
        mature: !!s.mature,
        nextProbe: s.nextProbe || null,
    };
}

function markSkParked(roomName, reason, now, sample) {
    if (!roomName) return;
    const life = skLifeOf(roomName) || {};
    life.state = SK_STATES.parked;
    if (reason) life.parkReason = reason;
    if (sample) life.parkSample = sample;
    // The old staffing and harvest ticks belong to the run that just ended.
    // Left in place, the next admission is judged as an expired staffing
    // window or a stale measured one and parks again at once.
    delete life.staffingSince;
    delete life.firstHarvestTick;
    delete life.windowStart;
    writeSkLife(roomName, life);
}

function markSkKept(roomName) {
    if (!roomName) return;
    const life = skLifeOf(roomName) || {};
    life.state = SK_STATES.kept;
    delete life.parkReason;
    writeSkLife(roomName, life);
}

/** Park-time decision inputs for a keeper remote, or null when it has none. */
function parkSampleFor(roomName) {
    const life = skLifeOf(roomName);
    return (life && life.parkSample) || null;
}

/** Compact SK lifecycle fields for seg30/seg33. */
function skLifePublish(roomName) {
    const life = skLifeOf(roomName);
    const out = {};
    if (!life) return out;
    const hold = holdOf(roomName);
    if (life.state) out.state = life.state;
    if (life.staffingSince > 0) out.staffingSince = life.staffingSince;
    if (life.firstHarvestTick > 0) out.firstHarvestTick = life.firstHarvestTick;
    const reason = (hold && hold.reason) || life.parkReason;
    if (reason) out.parkReason = reason;
    if (life.guard) out.guard = life.guard;
    if (life.parkSample) out.parkSample = life.parkSample;
    return out;
}

/**
 * Consecutive budget passes in which a keeper remote was CPU-drop-blocked
 * with no staffed harvester. Memory._netIdle[room] = {n, tick}. A gap longer
 * than two budget intervals breaks the run.
 */
function idlePassesOf(roomName, now) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._netIdle) return 0;
    const row = Memory._netIdle[roomName];
    if (!row || !(row.n > 0)) return 0;
    if (now - row.tick > INTERVAL * 2) return 0;
    return row.n;
}

function writeIdlePasses(roomName, n, now) {
    if (!roomName || typeof Memory === 'undefined') return;
    if (!(n > 0)) {
        if (Memory._netIdle) {
            delete Memory._netIdle[roomName];
            if (!Object.keys(Memory._netIdle).length) delete Memory._netIdle;
        }
        return;
    }
    if (!Memory._netIdle) Memory._netIdle = {};
    Memory._netIdle[roomName] = {n: n, tick: now};
}

/**
 * A live window is evidence for the blend only once hauling has caught up.
 * An unknown haulRatio (no planned haulers) is immature.
 */
function windowMature(stat) {
    if (!stat) return false;
    // remoteEstimate owns the rule and enforces it in forRemote for every
    // caller. Use it so the two gates cannot drift apart.
    try {
        const est = estimator();
        if (est && typeof est.windowMature === 'function') return !!est.windowMature(stat);
    } catch (e) { /* node harness: remoteEstimate is not resolvable by name */
    }
    if (stat.haulRatio === undefined) return true;
    if (stat.haulRatio === null) return false;
    return stat.haulRatio >= MATURE_HAUL_RATIO;
}

function blendedRow(colonyRoom, name, stat) {
    let est = null;
    try {
        est = estimator().forRemote(colonyRoom, name, {stat: stat || null});
    } catch (e) {
        est = null;
    }
    if (est) {
        return {
            epc: est.bEpc != null ? est.bEpc : est.epc,
            cpu: est.bCpu > 0 ? est.bCpu : est.cpu,
            net: est.bNet != null ? est.bNet : est.net,
            sources: est.sources > 0 ? est.sources : 0,
            // Unblended pre-harvest figures: the base of the corrected re-admit rule.
            estEpc: est.epc,
            estCpu: est.cpu,
            estNet: est.net,
        };
    }
    // A short window is not a substitute for the estimate. Judging it
    // parks a probe that has not produced a sample (skap1 (e)).
    if (stat && stat.cpu > 0.01 && stat.ticks >= MIN_SAMPLE && stat.energyTicks >= MIN_SAMPLE) {
        return {epc: stat.energyPerCpu, cpu: stat.cpu, net: stat.net, sources: 0, estEpc: null, estCpu: null, estNet: null};
    }
    return null;
}

function describeRoomExits(name) {
    if (!name) return null;
    if (typeof roomExits === 'function') return roomExits(name);
    if (typeof Game !== 'undefined' && Game.map && Game.map.describeExits) {
        return Game.map.describeExits(name);
    }
    return null;
}

function isOwnedName(name) {
    if (!name) return false;
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && typeof MY_ROOM_SET.has === 'function') {
        return MY_ROOM_SET.has(name);
    }
    return typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.indexOf(name) !== -1;
}

/** Rooms within `maxHops` cardinal exits of home. SK ranking uses 2. */
function nearbyRoomNames(home, maxHops) {
    const out = [];
    if (!home || !(maxHops > 0)) return out;
    const seen = Object.create(null);
    seen[home] = 1;
    let frontier = [home];
    for (let hop = 1; hop <= maxHops; hop++) {
        const next = [];
        for (let i = 0; i < frontier.length; i++) {
            const exits = describeRoomExits(frontier[i]);
            if (!exits) continue;
            for (const dir in exits) {
                const n = exits[dir];
                if (!n || seen[n]) continue;
                seen[n] = 1;
                next.push(n);
                out.push({room: n, hops: hop});
            }
        }
        frontier = next;
    }
    return out;
}

function safetySkip(mining, colonyRoom, remoteName) {
    if (!remoteName) return 'safety';
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (intel && intel.owner && typeof MY_USERNAME !== 'undefined' && intel.owner !== MY_USERNAME) {
        return 'safety';
    }
    if (!mining) return null;
    const colony = colonyRoom && colonyRoom.name;
    try {
        if (mining.foreignReservationTicks && mining.foreignReservationTicks(remoteName) > 0) {
            return 'safety';
        }
        if (mining.allyHoldsRemote && mining.allyHoldsRemote(remoteName)) return 'safety';
        if (mining.remotePersistentBlock && mining.remotePersistentBlock(remoteName)) return 'safety';
        if (mining.remoteEconomySuspended && mining.remoteEconomySuspended(remoteName)) return 'safety';
        const sk = mining.isSkRoomName ? mining.isSkRoomName(remoteName)
            : (mining.isKeeperYieldRoom && mining.isKeeperYieldRoom(remoteName));
        if (sk) {
            // One named verdict, so the skip map says why (hops, level, core...).
            if (mining.skCandidateVerdict && colonyRoom) {
                const verdict = mining.skCandidateVerdict(colonyRoom, remoteName);
                if (!verdict.ok) return verdict.reason || 'safety';
            } else {
                if (mining.skWithinHopRange && colony && !mining.skWithinHopRange(colony, remoteName)) {
                    return 'safety';
                }
                if (mining.skRoomPickable && colonyRoom && !mining.skRoomPickable(colonyRoom, remoteName)) {
                    return 'safety';
                }
            }
        }
    } catch (e) {
        return null;
    }
    return null;
}

/** Adjacent remotes follow pickColonyForAdjacentRemote. Null means nobody staffs. */
function colonyForBudgetRow(mining, home, remoteName, hops) {
    let adjacent = hops === 1;
    if (!adjacent && mining && mining.isExitNeighbor) {
        try { adjacent = !!mining.isExitNeighbor(home, remoteName); } catch (e) { adjacent = false; }
    }
    if (!adjacent) return home;
    if (!mining || !mining.pickColonyForAdjacentRemote) return home;
    try {
        return mining.pickColonyForAdjacentRemote(remoteName) || null;
    } catch (e) {
        return home;
    }
}

function collectRows(prev) {
    const held = Object.create(null);
    if (prev && prev.rooms) {
        for (let i = 0; i < prev.rooms.length; i++) held[prev.rooms[i]] = 1;
    }
    const rows = [];
    const seen = Object.create(null);
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS
        ? ROOM_REMOTE_TARGETS : Object.create(null);
    const staffed = Object.create(null);
    if (typeof Game !== 'undefined' && Game.creeps) {
        for (const cname in Game.creeps) {
            const mem = Game.creeps[cname] && Game.creeps[cname].memory;
            if (mem && mem.role === 'remoteHarvester' && mem.destination && !mem.recycling) {
                staffed[mem.destination] = 1;
            }
        }
    }
    const cpuMod = loadOptional('remoteCpu');
    const mining = loadOptional('remoteMining');

    function judgeRow(homeRoom, colony, name, opts) {
        const o = opts || {};
        const now = (typeof Game !== 'undefined' && Game.time) || 0;
        const hold = holdOf(name);
        const parked = holdParked(hold, now);
        const life = skLifeOf(name);
        let firstHarvest = life && life.firstHarvestTick;
        const keeper = o.keeper != null ? !!o.keeper : !!(mining && mining.isKeeperYieldRoom(name));
        const isStaffed = !!staffed[name];
        const staffable = isStaffed || harvesterQueuedFor(name, now);
        const blocked = cpuDropHeld(name);
        const rawStat = cpuMod ? cpuMod.windowStats(name) : null;
        // A parked residual (tiny CPU, leftover decay) is not evidence.
        // Guard-only ticks before firstHarvestTick are not either: the
        // measured window starts when a harvester works with the guard on site.
        const ignoreLive = parked || !!(keeper && !firstHarvest);
        const stat = ignoreLive ? null : rawStat;
        const mix = blendedRow(homeRoom, name, windowMature(stat) ? stat : null);
        const harvestReady = !keeper || skWindowReady(firstHarvest, now, rawStat && rawStat.ticks);
        const fullTicks = !!(stat && stat.ticks >= MIN_SAMPLE);
        // One maturity predicate: an immature window (hauling not caught up)
        // is never "measured", so it cannot veto on estimate figures. The
        // dead-window test below deliberately reads the raw full window.
        const measured = !!(fullTicks && stat.energyTicks >= MIN_SAMPLE && windowMature(stat));
        const keeperMeasured = !keeper || harvestReady;
        const staffing = !!(keeper && !firstHarvest && !blocked && !parked);
        if (staffing) beginStaffing(name, now);
        const lifeNow = staffing ? (skLifeOf(name) || life) : life;
        // Cost with no delivery, even when energyTicks never fill. Keepers
        // only after harvest so a guard-only ramp is not floor-judged.
        const dead = !!(deadWindow(stat, fullTicks && keeperMeasured, isStaffed, keeper)
            && (!keeper || firstHarvest));
        let measuredBad = false;
        try {
            measuredBad = !!(keeperMeasured && isStaffed && estimator().measuredBad(stat));
        } catch (e) { /* node harness: remoteEstimate is not resolvable by name */
        }
        const hardFail = !blocked && !staffing && (dead || measuredBad);
        if (keeper && blocked) {
            noteSkRemoval(name, 'cpuDrop', {
                epc: mix ? mix.epc : null,
                estEpc: mix ? mix.estEpc : null,
                net: mix ? mix.net : (rawStat ? rawStat.net : null),
                cpu: mix ? mix.cpu : (rawStat ? rawStat.cpu : null),
                delivered: rawStat ? rawStat.delivered : null,
                measured: measured && keeperMeasured,
                mature: windowMature(stat),
            });
        }
        // Drift is read from the snapshot taken BEFORE this window is recorded.
        // Comparing a window with the snapshot it just wrote would measure it
        // against its own estimate and block the first floor park.
        const priorDrift = driftOf(name);
        // Only a full staffed window outside a park or a CPU drop is an
        // actual. It feeds the decayed actual/estimate correction.
        // A keeper window with no live guard is a gap or recycle window, not
        // real mining. It must not move the actual/estimate correction.
        const guardUp = !keeper || !!(mining && mining.hasLiveSkAttacker && mining.hasLiveSkAttacker(name));
        if (!o.unheld && !parked && measured && keeperMeasured && isStaffed && !blocked && guardUp && windowMature(stat)) noteActive(name, stat, mix, now);
        const basis = (mix && mix.estEpc != null)
            ? {net: mix.estNet, cpu: mix.estCpu, epc: mix.estEpc}
            : null;
        const corr = (basis && hold) ? correctedEstimate(basis, snapOf(name), now) : null;
        const estimateOnly = !!(hold && corr && !(measured && keeperMeasured && isStaffed));
        // The staffing clock starts at the guard, not at the room paper.
        const staffClock = keeper
            ? skStaffClock(lifeNow,
                !!(mining && mining.hasLiveSkAttacker && mining.hasLiveSkAttacker(name)),
                skStaffTimeout(name, colony))
            : null;
        const decision = applyNetDecision(hold, {
            net: mix ? mix.net : (stat ? stat.net : 0),
            measured: ((measured && keeperMeasured && isStaffed) || dead),
            // A full measured window is judged on the blended figure. A
            // short window (for example right after a probe reset) is not
            // evidence: the room is judged on the unblended pre-harvest
            // estimate, or not at all when no estimate exists.
            epc: mix
                ? (measured && keeperMeasured ? mix.epc : (mix.estEpc != null ? mix.estEpc : null))
                : (measured && keeperMeasured && stat && stat.cpu > 0.01 ? stat.energyPerCpu : null),
            blocked: blocked,
            keeper: keeper,
            unstaffed: !isStaffed,
            dead: dead,
            heldPasses: idlePassesOf(name, now),
            parked: parked,
            corrected: parked ? corr : null,
            staffing: staffing,
            staffingSince: staffClock ? staffClock.since : (lifeNow && lifeNow.staffingSince),
            staffTimeout: staffClock ? staffClock.timeout : 0,
            windowTicks: rawStat ? rawStat.ticks : 0,
            windowNet: rawStat ? rawStat.net : 0,
            delivered: rawStat ? rawStat.delivered : 0,
            firstHarvestTick: firstHarvest,
            hardFail: hardFail,
            mature: !!(measured && keeperMeasured && windowMature(stat)),
            drift: priorDrift,
            streak: streakOf(name),
        }, now);
        if (!o.unheld) writeStreak(name, decision.streak || 0);
        if (decision.resetWindow && cpuMod && cpuMod.resetWindow) cpuMod.resetWindow(name);
        if (keeper && decision.resetWindow && !decision.parkReason) startProbeTrial(name, now);
        // Park is an explicit decision flag. A veto alone (a drop, a pending
        // probe, a probe not yet due) is not a park.
        if (keeper && decision.park) {
            const reason = decision.parkReason
                || (decision.hold && (decision.hold.reason || (decision.hold.floor ? 'floor' : 'net')))
                || 'net';
            const sample = parkSampleOf({
                tick: now,
                reason: reason,
                epc: mix ? mix.epc : null,
                estEpc: mix ? mix.estEpc : null,
                net: mix ? mix.net : (rawStat ? rawStat.net : null),
                cpu: mix ? mix.cpu : (rawStat ? rawStat.cpu : null),
                delivered: rawStat ? rawStat.delivered : null,
                haulRatio: rawStat ? rawStat.haulRatio : null,
                measured: measured && keeperMeasured,
                mature: windowMature(stat),
                nextProbe: decision.hold && decision.hold.probe > 0 ? decision.hold.probe : null,
            });
            markSkParked(name, reason, now, sample);
            if (decision.parkReason && typeof log !== 'undefined' && log && log.a) {
                const link = typeof roomLink === 'function' ? roomLink : function (n) { return n; };
                log.a(link(name) + ' SK park ' + decision.parkReason, 'REMOTE');
            }
        } else if (keeper && !decision.veto && !decision.hold && firstHarvest) {
            markSkKept(name);
        }
        if (!o.unheld) {
            writeHold(name, decision.hold);
            writeIdlePasses(name, decision.passes, now);
        }
        const safety = o.safety || null;
        const skipReason = safety
            || (blocked ? 'cpu' : undefined)
            || (decision.veto ? (decision.parkReason || (decision.hold && decision.hold.reason) || 'floor') : undefined);
        // A held room with no full staffed window ranks on the corrected
        // estimate, never on the residual.
        const pick = estimateOnly ? corr : mix;
        rows.push({
            room: name,
            colony: colony,
            cpu: pick && pick.cpu > 0 ? pick.cpu : (measured && keeperMeasured && stat && stat.cpu > 0 ? stat.cpu : 0),
            energyPerCpu: pick ? pick.epc : (measured && keeperMeasured && stat ? stat.energyPerCpu : 0),
            measured: measured && keeperMeasured,
            held: !!held[name] || !!o.held,
            veto: !!safety || !!blocked || decision.veto,
            vetoReason: skipReason,
            keeper: keeper,
            staffable: staffable,
            sources: mix && mix.sources > 0 ? mix.sources : 0,
            addon: !!o.addon,
            parent: o.parent || null,
        });
    }

    function maybeAddon(homeRoom, colony, skName) {
        if (!mining || !mining.getAdjacentSectorCenter) return;
        let center = null;
        try { center = mining.getAdjacentSectorCenter(skName); } catch (e) { center = null; }
        if (!center || seen[center]) return;
        seen[center] = 1;
        const safety = safetySkip(mining, homeRoom, center);
        judgeRow(homeRoom, colony, center, {
            addon: true,
            parent: skName,
            keeper: true,
            safety: safety,
            unheld: !held[center],
        });
    }

    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]] || [];
        let homeRecovery = false;
        try {
            const home = typeof Game !== 'undefined' && Game.rooms && Game.rooms[homes[i]];
            const governor = loadOptional('module.energyGovernor');
            homeRecovery = !!(home && governor && governor.roomInEnergyRecovery(home));
        } catch (e) {
            homeRecovery = false;
        }
        const homeRoom = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[homes[i]] : null;
        for (let j = 0; j < list.length; j++) {
            const name = list[j] && list[j].room;
            if (!name || seen[name]) continue;
            const owner = colonyForBudgetRow(mining, homes[i], name, 0);
            if (!owner) {
                seen[name] = 1;
                continue;
            }
            if (owner !== homes[i]) continue;
            seen[name] = 1;
            // A recovering colony does not take a new remote into the set.
            // One it already holds stays, so the next pass does not forget it.
            if (homeRecovery && !held[name]) continue;
            const keeper = !!(mining && mining.isKeeperYieldRoom(name));
            const safety = safetySkip(mining, homeRoom, name);
            judgeRow(homeRoom, owner, name, {keeper: keeper, safety: safety});
            if (keeper) maybeAddon(homeRoom, owner, name);
        }
        if (homeRecovery) continue;
        // Unheld exit neighbors and SK rooms out to 2 hops compete on epc.
        const nearby = nearbyRoomNames(homes[i], 2);
        for (let k = 0; k < nearby.length; k++) {
            const name = nearby[k].room;
            const hops = nearby[k].hops;
            if (!name || seen[name] || isOwnedName(name)) continue;
            const keeper = !!(mining && (mining.isKeeperYieldRoom
                ? mining.isKeeperYieldRoom(name)
                : (mining.isSkRoomName && mining.isSkRoomName(name))));
            if (hops > 1 && !keeper) continue;
            if (typeof isHighwayRoomName === 'function' && isHighwayRoomName(name)) continue;
            const intel = typeof INTEL !== 'undefined' && INTEL[name];
            if (intel && intel.sources === 0 && !keeper) continue;
            const owner = colonyForBudgetRow(mining, homes[i], name, hops);
            if (!owner) {
                seen[name] = 1;
                continue;
            }
            if (owner !== homes[i]) continue;
            seen[name] = 1;
            const safety = safetySkip(mining, homeRoom, name);
            judgeRow(homeRoom, owner, name, {
                keeper: keeper, safety: safety, held: false, unheld: true,
            });
            if (keeper && !safety) maybeAddon(homeRoom, owner, name);
        }
    }
    return rows;
}

function colonyCap(mining, homeRoom) {
    const out = {roomCap: 0, sourceCap: 0};
    if (!mining || !homeRoom) return out;
    try {
        if (mining.maxRemoteRoomsForColony) {
            const storage = mining.colonyHasOwnStorage ? mining.colonyHasOwnStorage(homeRoom) : true;
            out.roomCap = storage ? mining.maxRemoteRoomsForColony(homeRoom) : 1;
        }
        if (mining.remoteSourceStaffCap) out.sourceCap = mining.remoteSourceStaffCap(homeRoom);
    } catch (e) { /* caps optional in harnesses */
    }
    return out;
}


/**
 * Empire pool. A remote the per-colony split skipped for allowance is admitted
 * when the empire still has unused CPU. Colony room and source caps still hold,
 * and an add-on is admitted only when its parent SK room is chosen. Mutates
 * colonies, chosen and skip. Returns the empire CPU used after pooling.
 */
function poolAdmit(homes, byColony, colonies, chosen, skip, budget, used) {
    let total = used;
    for (let h = 0; h < homes.length; h++) {
        const home = homes[h];
        const col = colonies[home];
        if (!col) continue;
        const rows = byColony[home] || [];
        const byRoom = Object.create(null);
        for (let i = 0; i < rows.length; i++) byRoom[rows[i].room] = rows[i];
        let roomsNow = 0;
        let sourcesUsed = 0;
        for (let i = 0; i < col.rooms.length; i++) {
            const r = byRoom[col.rooms[i]];
            if (!r) continue;
            if (!r.addon) roomsNow++;
            sourcesUsed += r.sources > 0 ? r.sources : 1;
        }
        const order = rows.slice().sort(function (a, b) { return (b.energyPerCpu || 0) - (a.energyPerCpu || 0); });
        for (let i = 0; i < order.length; i++) {
            const row = order[i];
            if (!row || !row.room) continue;
            if (col.skip[row.room] !== 'allowance') continue;
            if (row.addon && !(row.parent && col.rooms.indexOf(row.parent) !== -1)) continue;
            const cpu = row.cpu > 0 ? row.cpu : DEFAULT_CPU;
            const sources = row.sources > 0 ? row.sources : 1;
            if (total + cpu > budget) continue;
            if (!row.addon && col.roomCap && roomsNow >= col.roomCap) continue;
            if (col.sourceCap && sourcesUsed + sources > col.sourceCap) continue;
            col.rooms.push(row.room);
            chosen.push(row.room);
            delete col.skip[row.room];
            delete skip[row.room];
            total += cpu;
            col.used = round1(col.used + cpu);
            if (!row.addon) roomsNow++;
            sourcesUsed += sources;
        }
    }
    return total;
}

/**
 * A room is stranded when it is not owned and either no colony lists it in
 * ROOM_REMOTE_TARGETS, it is parked, or it is not in the chosen set and has
 * no live harvester.
 */
function strandedRemoteRoom(roomName, saved) {
    if (!roomName || isOwnedName(roomName)) return false;
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS
        ? ROOM_REMOTE_TARGETS : Object.create(null);
    let listed = false;
    for (const colony in targets) {
        const list = targets[colony] || [];
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].room === roomName) {
                listed = true;
                break;
            }
        }
        if (listed) break;
    }
    if (!listed) return true;
    if (netHeld(roomName)) return true;
    const chosenNow = !!(saved && saved.rooms && saved.rooms.indexOf(roomName) !== -1);
    return !chosenNow && !liveHarvesterFor(roomName);
}

function refresh() {
    if (typeof Game === 'undefined') return null;
    const prev = read();
    const bucket = (Game.cpu && Game.cpu.bucket != null) ? Game.cpu.bucket : null;
    const low = bucket != null && bucket < LOW_BUCKET;
    if (prev && prev.tick && Game.time - prev.tick < INTERVAL) {
        if (!(low && !prev.low)) return prev;
    }
    const limit = (Game.cpu && Game.cpu.limit) || 0;
    const budget = empireBudget(limit, bucket);
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const nHomes = Math.max(1, homes.length);
    const share = Math.round(budget / nHomes * 10) / 10;
    const allRows = collectRows(prev);
    const byColony = Object.create(null);
    for (let i = 0; i < allRows.length; i++) {
        const row = allRows[i];
        const col = row.colony || homes[0] || '';
        if (!byColony[col]) byColony[col] = [];
        byColony[col].push(row);
    }
    const mining = loadOptional('remoteMining');
    const chosen = [];
    const colonies = Object.create(null);
    const skip = Object.create(null);
    const estEpc = Object.create(null);
    let used = 0;
    let closed = false;
    let marginal = 0;
    for (let i = 0; i < homes.length; i++) {
        const home = homes[i];
        const homeRoom = Game.rooms ? Game.rooms[home] : null;
        const cap = colonyCap(mining, homeRoom);
        const decision = selectRows(byColony[home] || [], share, {
            hysteresis: HYSTERESIS,
            holdSlack: HOLD_SLACK,
            defaultCpu: DEFAULT_CPU,
            roomCap: cap.roomCap,
            sourceCap: cap.sourceCap,
            colony: home,
        });
        colonies[home] = {
            rooms: decision.rooms,
            skip: decision.skip || {},
            estEpc: decision.estEpc || {},
            used: round1(decision.used),
            share: share,
            roomCap: cap.roomCap,
            sourceCap: cap.sourceCap,
            closed: decision.closed ? 1 : 0,
        };
        const swaps = decision.swaps || [];
        for (let s = 0; s < swaps.length; s++) logSwap(swaps[s]);
        for (const room in decision.skip) skip[room] = decision.skip[room];
        for (const room in decision.estEpc) estEpc[room] = round1(decision.estEpc[room]);
        for (let j = 0; j < decision.rooms.length; j++) chosen.push(decision.rooms[j]);
        used += decision.used;
        if (decision.closed) closed = true;
        if (decision.yieldPerCPU > marginal) marginal = decision.yieldPerCPU;
    }
    used = poolAdmit(homes, byColony, colonies, chosen, skip, budget, used);
    // Harnesses with no MY_ROOMS still rank the collected rows as one colony.
    if (!homes.length && allRows.length) {
        const decision = selectRows(allRows, budget, {
            hysteresis: HYSTERESIS,
            holdSlack: HOLD_SLACK,
            defaultCpu: DEFAULT_CPU,
        });
        for (let j = 0; j < decision.rooms.length; j++) chosen.push(decision.rooms[j]);
        used = decision.used;
        if (decision.closed) closed = true;
        marginal = decision.yieldPerCPU;
        for (const room in decision.skip) skip[room] = decision.skip[room];
        for (const room in decision.estEpc) estEpc[room] = round1(decision.estEpc[room]);
    }
    let yieldValue = marginal;
    if (!(yieldValue > 0) && accountHot()) yieldValue = SIZING_YIELD_SEED;
    const saved = {
        tick: Game.time,
        budget: round1(budget),
        used: round1(used),
        yieldPerCPU: round1(yieldValue),
        rooms: chosen,
        closed: closed ? 1 : 0,
        low: low ? 1 : 0,
        colonies: colonies,
        skip: skip,
        estEpc: estEpc,
    };
    if (typeof Memory !== 'undefined') Memory._remoteBudget = saved;
    reconcileSkGuards();
    const sweep = loadOptional('planCleanup');
    if (sweep && sweep.sweepStrandedRemoteSites) {
        try {
            sweep.sweepStrandedRemoteSites(function (r) {
                return strandedRemoteRoom(r, saved);
            }, Game.time);
        } catch (e) { /* optional */
        }
    }
    return saved;
}

/**
 * Record why a keeper remote stopped being staffed, once per reason per
 * window. Writes to _skLife.parkReason and logs a single line. Does not
 * change the hold itself; callers still decide the veto.
 */
function noteSkRemoval(roomName, reason, fields) {
    if (!roomName || !reason) return;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const life = skLifeOf(roomName) || {};
    const prevReason = life.parkReason;
    const prevAt = life.removedAt || 0;
    if (prevReason === reason && now - prevAt < INTERVAL) return;
    life.parkReason = reason;
    life.removedAt = now;
    const f = fields || {};
    const est = cachedEstimate(roomName);
    const cpuMod = loadOptional('remoteCpu');
    const stat = cpuMod ? cpuMod.windowStats(roomName) : null;
    const sample = Object.assign({
        tick: now,
        reason: reason,
        epc: est ? (est.bEpc != null ? est.bEpc : est.epc) : null,
        estEpc: est ? est.epc : null,
        net: est ? (est.bNet != null ? est.bNet : est.net) : (stat ? stat.net : null),
        cpu: est ? (est.bCpu > 0 ? est.bCpu : est.cpu) : (stat ? stat.cpu : null),
        delivered: stat ? stat.delivered : null,
        haulRatio: stat ? stat.haulRatio : null,
        measured: !!(stat && stat.ticks >= MIN_SAMPLE && stat.energyTicks >= MIN_SAMPLE),
        mature: windowMature(stat),
    }, f);
    life.removedSample = parkSampleOf(sample);
    writeSkLife(roomName, life);
    if (typeof log !== 'undefined' && log && log.a) {
        log.a(roomName + ' SK removed ' + reason, 'REMOTE');
    }
}

/**
 * A measured or kept keeper room with no live guard and no queued guard is
 * stale. Move it to parked with a reason so the spawn side can see the gap
 * instead of silently waiting. Returns true when the state was changed.
 */
function reconcileSkGuard(roomName, guardAlive, guardQueued) {
    if (!roomName) return false;
    const life = skLifeOf(roomName);
    if (!life || (life.state !== SK_STATES.measured && life.state !== SK_STATES.kept)) return false;
    if (guardAlive || guardQueued) return false;
    noteSkRemoval(roomName, 'guardGap');
    markSkParked(roomName, 'guardGap', (typeof Game !== 'undefined' && Game.time) || 0);
    return true;
}

/**
 * Each budget pass: a measured/kept keeper room with no guard alive or queued
 * either gets a guard queued (when admitted) or is parked with a reason.
 */
function reconcileSkGuards() {
    const mining = loadOptional('remoteMining');
    if (!mining) return;
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS
        ? ROOM_REMOTE_TARGETS : Object.create(null);
    const seen = Object.create(null);
    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]] || [];
        for (let j = 0; j < list.length; j++) {
            const name = list[j] && list[j].room;
            if (!name || seen[name]) continue;
            seen[name] = 1;
            if (!mining.isKeeperYieldRoom || !mining.isKeeperYieldRoom(name)) continue;
            const life = skLifeOf(name);
            if (!life || (life.state !== SK_STATES.measured && life.state !== SK_STATES.kept)) continue;
            const guardAlive = mining.hasLiveSkAttacker ? mining.hasLiveSkAttacker(name) : false;
            const guardQueued = mining.skReplacementInFlight
                ? mining.skReplacementInFlight('SKAttacker', name) : false;
            if (guardAlive || guardQueued) continue;
            if (admit(name)) {
                const spawn = loadOptional('spawnRemote');
                if (spawn && spawn.queueSkGuard && spawn.queueSkGuard(name, homes[i])) continue;
            }
            reconcileSkGuard(name, false, false);
        }
    }
}

function holdOf(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._netPark) return null;
    const hold = Memory._netPark[roomName];
    if (!hold) return null;
    if (typeof hold === 'number') return {probe: hold, reset: 0};
    return hold;
}

function writeHold(roomName, hold) {
    if (!roomName || typeof Memory === 'undefined') return;
    if (!hold) {
        if (Memory._netPark) delete Memory._netPark[roomName];
        if (Memory._netPark && !Object.keys(Memory._netPark).length) delete Memory._netPark;
        return;
    }
    if (!Memory._netPark) Memory._netPark = {};
    const row = {probe: hold.probe, reset: hold.reset ? 1 : 0, floor: hold.floor ? 1 : 0};
    if (hold.reason) row.reason = hold.reason;
    else if (hold.floor) row.reason = 'floor';
    Memory._netPark[roomName] = row;
}

/**
 * True while the remote is parked by a floor verdict (energy-per-CPU or dead window).
 * @param {string} roomName
 * @returns {boolean}
 */
function floorParked(roomName) {
    const hold = holdOf(roomName);
    return !!(hold && hold.floor);
}

function cpuDropUntil(entry) {
    if (entry == null) return 0;
    if (typeof entry === 'number') return entry;
    return entry.until || 0;
}

/** True while the room is under a CPU drop (Memory._cpuDrop) and the drop has not expired. */
function cpuDropHeld(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._cpuDrop) return false;
    const until = cpuDropUntil(Memory._cpuDrop[roomName]);
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return until > now;
}

/** True while the remote is dropped and its probe window has not opened. */
function netHeld(roomName) {
    if (cpuDropHeld(roomName)) return true;
    const hold = holdOf(roomName);
    if (!hold) return false;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return hold.probe > now;
}

/**
 * Parked remotes skip civilian staff and the SKAttacker. The guard is
 * admission of an economic remote, not a combat decision: a parked room
 * never pays 4410 energy for a body that will have no miners. Defense
 * roles for owned rooms are not this function. Commodity miners and
 * haulers stay parked too.
 */
const STAFF_GATED_ROLES = {
    hauler: 1,
    remoteHauler: 1,
    reserver: 1,
    builder: 1,
    remoteBuilder: 1,
    roadBuilder: 1,
};
const HARVEST_QUEUE_TTL = 150;

/** True when a remoteHarvester is alive with this room as its destination (per-tick map). */
function liveHarvesterFor(roomName) {
    if (!roomName) return false;
    try {
        return !!require('module.energyTracker').liveRemoteHarvesterRooms()[roomName];
    } catch (e) {
        return false;
    }
}

/** True when a harvester for this room was queued within HARVEST_QUEUE_TTL ticks. */
function harvesterQueuedFor(roomName, now) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._harvestQueued) return false;
    const at = Memory._harvestQueued[roomName];
    if (!(at > 0)) return false;
    const t = now != null ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    return t - at <= HARVEST_QUEUE_TTL;
}

/** Records that a harvester for this room has been queued. Called by the spawn path. */
function noteHarvesterQueued(roomName, now) {
    if (!roomName || typeof Memory === 'undefined') return;
    const at = now || ((typeof Game !== 'undefined' && Game.time) || 0);
    if (!Memory._harvestQueued) Memory._harvestQueued = {};
    Memory._harvestQueued[roomName] = at;
}

// A harvested source stays staffed for this many ticks after its last harvest.
const SOURCE_HARVEST_TTL = 150;

function srcHarvestedAt(sourceId) {
    if (!sourceId || typeof Memory === 'undefined' || !Memory._srcHarvest) return 0;
    return Memory._srcHarvest[sourceId] || 0;
}

/** Records a successful harvest on an assigned remote source. Called by the harvester role. */
function noteSourceHarvest(sourceId, now) {
    if (!sourceId || typeof Memory === 'undefined') return;
    const at = now || ((typeof Game !== 'undefined' && Game.time) || 0);
    if (!Memory._srcHarvest) Memory._srcHarvest = {};
    Memory._srcHarvest[sourceId] = at;
}

/** True when a live, on-site harvester is working this source. */
function liveStaffedSourceFor(sourceId) {
    if (!sourceId) return false;
    try {
        return !!require('module.energyTracker').liveStaffedSourceIds()[sourceId];
    } catch (e) {
        return false;
    }
}

/** Per-source staffing: harvested recently, or a live harvester is on site. */
function sourceStaffedById(sourceId) {
    if (!sourceId) return false;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const at = srcHarvestedAt(sourceId);
    if (at > 0 && now - at <= SOURCE_HARVEST_TTL) return true;
    return liveStaffedSourceFor(sourceId);
}

/**
 * A remote source is staffed when a harvester is on site for it. With a
 * source id the check is per source. Without one it falls back to the room.
 * Owned rooms are not remotes and always pass.
 */
function sourceStaffed(roomName, sourceId) {
    if (!roomName) return false;
    if (isOwnedName(roomName)) return true;
    if (sourceId) return sourceStaffedById(sourceId);
    if (liveHarvesterFor(roomName)) return true;
    return false;
}

/**
 * Parked remotes skip civilian staff and the SKAttacker. A hauler, reserver
 * or builder also waits until a harvester is live or queued for the room, so
 * a released room cannot re-cost before its miner exists.
 */
function netHeldBlocksRole(role, roomName, sourceId) {
    if (netHeld(roomName)) return true;
    if (STAFF_GATED_ROLES[role] && !sourceStaffed(roomName, sourceId)) return true;
    return false;
}

function admit(roomName) {
    if (cpuDropHeld(roomName)) return false;
    if (netHeld(roomName)) return false;
    // A parked room whose probe is due but whose corrected estimate is still
    // under restore stays out until the budget pass decides (or it fades).
    if (!readmitOk(roomName)) return false;
    // Staffing is deliberately not an admission gate: harvesters are queued
    // only for admitted rooms, so requiring one here would deadlock a new
    // remote. Civilian roles are gated on staffing by netHeldBlocksRole, and
    // an unstaffed dead window is parked by the budget pass (applyNetDecision).
    const saved = read();
    if (!saved || !saved.closed || !saved.rooms || !roomName) return true;
    for (let i = 0; i < saved.rooms.length; i++) {
        if (saved.rooms[i] === roomName) return true;
    }
    return false;
}

function dropUnchosen(colonyName) {
    const saved = read();
    if (!colonyName || !saved || !saved.rooms) return;
    const keep = Object.create(null);
    for (let i = 0; i < saved.rooms.length; i++) keep[saved.rooms[i]] = 1;
    let mining = null;
    try { mining = require('remoteMining'); } catch (e) { return; }
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colonyName]) || [];
    const seen = Object.create(null);
    const drop = [];
    for (let i = 0; i < targets.length; i++) {
        const name = targets[i] && targets[i].room;
        if (!name || seen[name] || keep[name]) continue;
        seen[name] = 1;
        const park = typeof Memory !== 'undefined' && Memory._netPark ? Memory._netPark[name] : null;
        const floorLow = !!(park && park.floor);
        // An unparked remote whose estimate clears the restore line stays,
        // even when the set closed without it.
        const estEpc = saved.estEpc ? saved.estEpc[name] : undefined;
        if (!park && estEpc != null && estEpc >= ENERGY_PER_CPU_RESTORE) continue;
        // A net-parked room keeps its paper so the probe can run. An unchosen
        // room drops only when the set closed. A floor-parked remote always
        // drops, exit neighbors and keeper rooms included.
        if (!floorLow && (park || !saved.closed)) continue;
        if (floorLow) {
            // Write the hold once. An existing floor hold is the probe; pushing
            // it every refresh (ingest re-adds the neighbour, drop runs again)
            // is how a parked keeper never got a full staffed sample.
            const existing = holdOf(name);
            if (!existing || !existing.floor) {
                const now = (typeof Game !== 'undefined' && Game.time) || 0;
                writeHold(name, {probe: now + MIN_SAMPLE, reset: 0, floor: true, reason: 'floor'});
            }
        }
        drop.push({room: name, why: floorLow ? 'floorPark' : 'budgetUnchosen'});
    }
    for (let i = 0; i < drop.length; i++) {
        mining.dropRemoteFromColony(colonyName, drop[i].room, drop[i].why);
    }
}

function stats() {
    const saved = read();
    let recovery = 0;
    try {
        recovery = loadOptional('module.energyGovernor').recoveryCount();
    } catch (e) {
        recovery = 0;
    }
    let skGate = {};
    try {
        const miningMod = loadOptional('remoteMining');
        if (miningMod && miningMod.skGateCounts) skGate = miningMod.skGateCounts();
    } catch (e) {
        skGate = {};
    }
    if (!saved) return {budget: 0, used: 0, yieldPerCPU: 0, recovery: recovery, skGate: skGate};
    return {
        skGate: skGate,
        budget: saved.budget || 0,
        used: saved.used || 0,
        yieldPerCPU: saved.yieldPerCPU || 0,
        recovery: recovery,
        skip: saved.skip || {},
        estEpc: saved.estEpc || {},
        colonies: saved.colonies || {},
    };
}

module.exports = {
    INTERVAL: INTERVAL,
    DEAD_DELIVERED: DEAD_DELIVERED,
    IDLE_BLOCKED_PASSES: IDLE_BLOCKED_PASSES,
    deadWindow: deadWindow,
    BUDGET_SHARE: BUDGET_SHARE,
    LOW_BUCKET: LOW_BUCKET,
    LOW_BUCKET_SHARE: LOW_BUCKET_SHARE,
    HYSTERESIS: HYSTERESIS,
    HOLD_SLACK: HOLD_SLACK,
    DEFAULT_CPU: DEFAULT_CPU,
    MIN_SAMPLE: MIN_SAMPLE,
    SIZING_YIELD_SEED: SIZING_YIELD_SEED,
    NET_RESTORE: NET_RESTORE,
    ENERGY_PER_CPU_FLOOR: ENERGY_PER_CPU_FLOOR,
    ENERGY_PER_CPU_RESTORE: ENERGY_PER_CPU_RESTORE,
    SK_GUARD_SPAWN: SK_GUARD_SPAWN,
    SK_STAFF_TRAVEL_DEFAULT: SK_STAFF_TRAVEL_DEFAULT,
    SK_STATES: SK_STATES,
    floorBelow: floorBelow,
    CORRECTION_HALF_LIFE: CORRECTION_HALF_LIFE,
    correctedEstimate: correctedEstimate,
    snapOf: snapOf,
    driftFor: driftFor,
    writeSnap: writeSnap,
    holdParked: holdParked,
    readmitOk: readmitOk,
    netEnergy: netEnergy,
    netVeto: netVeto,
    netStaff: netStaff,
    applyNetDecision: applyNetDecision,
    netHeld: netHeld,
    floorParked: floorParked,
    cpuDropHeld: cpuDropHeld,
    netHeldBlocksRole: netHeldBlocksRole,
    sourceStaffed: sourceStaffed,
    sourceStaffedById: sourceStaffedById,
    noteSourceHarvest: noteSourceHarvest,
    noteHarvesterQueued: noteHarvesterQueued,
    empireBudget: empireBudget,
    refresh: refresh,
    yieldPerCpu: yieldPerCpu,
    admit: admit,
    dropUnchosen: dropUnchosen,
    stats: stats,
    collectRows: collectRows,
    selectRows: selectRows,
    nearbyRoomNames: nearbyRoomNames,
    skWindowReady: skWindowReady,
    skLifeOf: skLifeOf,
    writeSkLife: writeSkLife,
    skState: skState,
    skStaffTimeout: skStaffTimeout,
    beginStaffing: beginStaffing,
    startProbeTrial: startProbeTrial,
    noteSkHarvest: noteSkHarvest,
    setSkGuardName: setSkGuardName,
    markSkParked: markSkParked,
    markSkKept: markSkKept,
    skLifePublish: skLifePublish,
    parkSampleOf: parkSampleOf,
    parkSampleFor: parkSampleFor,
    noteSkRemoval: noteSkRemoval,
    reconcileSkGuard: reconcileSkGuard,
    reconcileSkGuards: reconcileSkGuards,
};
