/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Refactored & Deep-Dived by Grok (xAI) - May 2026
 *
 * Version 2.0 - Major CPU + Logic Improvements
 *
 * Key optimizations:
 * - findStaging is now extremely cheap (uses cached safe 2x2 positions + simple spiral search).
 * - Slot assignment is now greedy (no more 6! permutations every tick).
 * - Squad list is cached and cleaned once per tick.
 * - Formation checks are skipped during safe transit.
 * - Orientation only updates when actually needed.
 * - Better reuse of shibSquadMovement / shibMove.
 * - Cleaner state management and safety checks.
 *
 * Behavior is identical (or better) — just much lighter on CPU.
 */

const profiler = require("tools.profiler");
// Pull the canonical formation offsets from the pathfinder so this role and the
// squad cost-matrix builder can't drift out of sync. 0 NW / 1 SE / 2 NE / 3 SW.
const {
    QUAD_FOLLOWER_OFFSETS: QUAD_OFFSETS,
    followerOffsets,
    formationRange,
    exitDirectionTo,
    posAfterMove,
    offsetPos,
    wouldEnterDest,
    tileBlocked,
    inlandOffExit,
    onExitTile,
    minAttackTowerDamage,
    quadSquare,
    planPackedRotation,
    massAttackAim,
    planRevertSteps,
    planPadSteps
} = require("module.pathFinder");
const {isBumperCandidate, yieldOccupant, vacatePos} = require("pathTraffic");
const {
    squadCanTankTowerDumps,
    squadSurvivesIncoming,
    getSiegeTowerDamage,
    creepDamageAt,
    afterRampart,
    unfoldedLostHits,
    hostileThreats,
    closeBlocked
} = require("bodySiegeBoosts");
const idleMilitary = require("spawnIdleMilitary");
const spawnState = require("spawnState");
const militaryBudget = require("militaryBudget");
const {getShibSquadMove, clearShibSquadMove} = require("pathUtils");
const attackIntel = require("pathAttackIntel");
const siegeLog = require("siegeLog");
const {trackDbg: traceDbg} = require("role.longbowSquad.trace");
// Lazy, cached siegeSquad handle. Resolved on first use, not per call.
// Every hot path goes through siegeShape() instead of require('siegeSquad').
let siegeShapeCache = null;
function siegeShape() {
    if (!siegeShapeCache) siegeShapeCache = require('siegeSquad');
    return siegeShapeCache;
}
// A leftover labWait on a finished body still counts toward a stuck streak.
// Only evaluated when labWait is set, so the common path never reaches require.
const labWaitHolds = (rec, creep) => rec.labWait && require('siegeSquad').boostsPending(creep.memory);
// Cheap trace-window gate: no leader walk, no Game.getObjectById, no
// mutation. True when dojoDebug is on, or when this body is a committed
// waitFor wave whose own commitTick (leader book) has not expired.
// Followers without their own commitTick stay conservative (true) and
// confirm via inQuadTraceWindow at the call site.
function quadTraceActive(creep) {
    if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) return true;
    if (!creep || !creep.memory) return false;
    const misc = creep.memory.misc;
    if (!misc || !(misc.waitFor > 1)) return false;
    if (!(creep.memory.initialFormUp || misc.sealed)) return false;
    const dest = creep.memory.destination;
    if (dest && creep.pos && creep.pos.roomName === dest) return true;
    if (misc.commitTick != null && typeof Game !== 'undefined'
        && Game.time - misc.commitTick >= 100) return false;
    return true;
}
const trackDbg = (creep) => {
    if (!quadTraceActive(creep)) {
        return {intents: 0, sites: [], moved: false, hadMove: false, labWait: false};
    }
    return traceDbg(creep, labWaitHolds, siegeShape());
};

const stagingCache = {}; // creepId → {x, y, tick, roomName}
// Last inland 2×2, heap only. The unpack tick reads the previous tick's square
// and steps back onto it. A global reset just falls through to the inland pad.
const quadAnchors = Object.create(null);
const inlandPads = Object.create(null);
const musterCache = {}; // roomName → {x, y, tick}
const STAGING_CACHE_TTL = 20;
const MUSTER_CACHE_TTL = 50;


// Seven move-family wrappers, built once at module load. Each reads its
// original method from this._quadMoveOrig[name] and the role instance from
// this._quadRole (set per tick by armQuadTrace).
function makeQuadMoveWrapper(name) {
    return function (target) {
        const role = this._quadRole;
        const orig = this._quadMoveOrig[name];
        const direct = name === 'move' || name === 'moveTo' || name === 'moveByPath';
        const nested = !!(direct && this._moveDepth);
        const engine = !nested && (direct || name === 'shibMove' || name === 'shibSquadMovement');
        if (!direct) this._moveDepth = (this._moveDepth || 0) + 1;
        if (direct && typeof target === 'number' && role.refuseSquadMove(this, target)) {
            if (!this._moveIssuer) this._moveIssuer = 'refused';
            if (!direct) this._moveDepth--;
            role.recordQuadMove(this, name, target, typeof ERR_INVALID_ARGS !== 'undefined' ? ERR_INVALID_ARGS : -10, nested);
            return typeof ERR_INVALID_ARGS !== 'undefined' ? ERR_INVALID_ARGS : -10;
        }
        const shape = siegeShape();
        const issuedDir = typeof target === 'number' ? target : 0;
        const nextRank = shape.movePriority(!!this._engineIssue, this._moveIssuer || this._quadPath || '', issuedDir);
        // A rank-0 move after an engine move this tick is a second intent. Drop it.
        const dropped = this._quadMoveDoneTick === Game.time && nextRank === 0
            && (name === 'move' || name === 'shibMove');
        let decision = engine
            ? shape.squadMoveDecision(this._moveRank || 0, nextRank)
            : {apply: true, later: false, rank: this._moveRank || 0};
        if (dropped) decision = {apply: false, later: false, rank: this._moveRank || 0};
        if (!decision.apply) {
            if (!direct) this._moveDepth--;
            this._moveLater = !!decision.later;
            if (decision.rank) this._moveRank = decision.rank;
            role.recordQuadMove(this, name, target, typeof OK !== 'undefined' ? OK : 0, nested);
            this._moveLater = false;
            return direct ? (typeof OK !== 'undefined' ? OK : 0) : false;
        }
        if (decision.rank) this._moveRank = decision.rank;
        let rc;
        try {
            rc = orig.apply(this, arguments);
        } catch (err) {
            if (!direct) this._moveDepth--;
            role.recordQuadMove(this, name, target, 'throw', nested);
            throw err;
        }
        if (!direct) this._moveDepth--;
        if (rc === (typeof OK !== 'undefined' ? OK : 0) || rc === true || rc === null) {
            this._quadMoveDoneTick = Game.time;
        }
        role.recordQuadMove(this, name, target, rc, nested);
        return rc;
    };
}

const QUAD_MOVE_NAMES = ['move', 'moveTo', 'moveByPath', 'shibMove', 'shibSquadMovement', 'cancelOrder', 'pull'];
const QUAD_MOVE_WRAPPERS = {};
for (let i = 0; i < QUAD_MOVE_NAMES.length; i++) {
    QUAD_MOVE_WRAPPERS[QUAD_MOVE_NAMES[i]] = makeQuadMoveWrapper(QUAD_MOVE_NAMES[i]);
}

function patrolDestHot(dest) {
    const intel = typeof INTEL !== 'undefined' && dest && INTEL[dest];
    if (!intel) return false;
    if (intel.threatLevel) return true;
    if (intel.invaderTTL && intel.invaderTTL > Game.time) return true;
    return !!(intel.lastInvaderSighting && intel.lastInvaderSighting + 200 > Game.time);
}

function sweepFormupCaches() {
    if (Game.time % 50 !== 0) return;
    for (const id in stagingCache) {
        const c = stagingCache[id];
        if (!c || c.tick + STAGING_CACHE_TTL <= Game.time || !Game.getObjectById(id)) {
            delete stagingCache[id];
        }
    }
    for (const roomName in musterCache) {
        const c = musterCache[roomName];
        if (!c || c.tick + MUSTER_CACHE_TTL <= Game.time) delete musterCache[roomName];
    }
}

// Forming waves idle at least this far from every spawn so they do not occupy
// the spawn apron (creeps pop onto range-1 tiles).
const MUSTER_MIN_SPAWN_RANGE = 3;

// Ticks of consistent disagreement before a threat-driven orientation flip
// commits. Each flip invalidates the cached squad path in shibSquadMovement,
// so we eat one PathFinder.search per flip.
const ORIENTATION_HYSTERESIS_TICKS = 5;

// Squad-health ratio that ends a committed retreat. Higher than the trigger
// thresholds (0.45 / 0.7) so a single heal tick doesn't bounce us back into combat.
const RETREAT_RECOVERY_THRESHOLD = 0.8;

// Per-creep hits ratio below which the squad retreats regardless of average — a
// dying ally inside an otherwise healthy quad shouldn't be hidden by the mean.
const RETREAT_CRITICAL_PER_CREEP = 0.25;

// Trend window for shouldRetreat. A 1-tick delta misses spikes that settle for
// a single tick before resuming; averaging the last N ticks gives a more stable
// "are we losing ground?" signal.
const RETREAT_TREND_WINDOW = 3;

// Recycle an incomplete wave below this TTL (only if nothing is still incoming).
const FORMING_ABANDON_TTL = 600;

// Incomplete wave with nothing queued/spawning/walking in: recycle after this.
const FORMING_STALL_TICKS = 500;

// Assembled wave waiting on labs. Past this, commit if required boosts landed
// or recycle a siege that never got HEAL/TOUGH.
const BOOST_WAIT_TICKS = 300;
const FORM_ABORT_LOG_TICKS = 100;

// Top off unassembled bodies on an idle spawn. 25 below cap so a fresh 1500
// spawn does not walk back for a single tick. Assembled waves boost instead —
// this target is ~12 TTL per renew and cannot stay satisfied.
const FORMING_RENEW_TARGET = CREEP_LIFE_TIME - 25;

// After commit, wait this long for stragglers in the home room. Clock starts
// only when every live member is in the colony. Timeout still requires 3
// together so one body on the labs cannot hop dest alone.
const DEPART_GATHER_TICKS = 50;

// BEGIN contestOrphan
// A contestRemote body with no destination: the contest is gone and nothing
// in operationManagement handles it. Idle-pool and recycling bodies are excluded.
function contestOrphan(memory) {
    return !!(memory && memory.operation === 'contestRemote' && !memory.destination && !memory.idleMil && !memory.recycling);
}
// END contestOrphan

class RoleLongbowSquad {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.squad = null; // lazy cached
        this.performRoleActions();
    }

    getSquad() {
        if (this.squad !== null) return this.squad;

        this.squad = [];
        const liveIds = [];
        for (const id of this.creep.memory.squadMembers || []) {
            const member = Game.getObjectById(id);
            if (member) {
                this.squad.push(member);
                liveIds.push(id);
            }
        }
        if (liveIds.length !== (this.creep.memory.squadMembers || []).length) {
            this.creep.memory.squadMembers = liveIds;
        }
        return this.squad;
    }

    // SB-64 low-tower transit invariant: a released four-creep low-tower squad
    // that has begun crossing keeps one authoritative transit state until it
    // arrives or the op is gone. squadEngine owns that state; the role must
    // not restart or reverse the crossing with a per-creep move.
    // Centralized release check (siegeLowTower.transitReleaseReady):
    // full quad, all in dest, safely inland (depth>=3), formed square.
    lowTowerTransitReleaseReady(wave, dest) {
        if (!dest || !wave || wave.length !== 4) return false;
        // Single authoritative decision (siegeLowTower.movementDecision,
        // also used by squadEngine via transitState). No local
        // depth/square fallback: a second definition alternated with the
        // engine's check at the entry ring.
        try {
            const lt = require('siegeLowTower');
            const op = (typeof Memory !== 'undefined' && Memory && Memory.targetRooms) ? Memory.targetRooms[dest] : null;
            if (!lt || !op || typeof lt.transitState !== 'function') return false;
            const plain = [];
            for (let i = 0; i < wave.length; i++) {
                const m = wave[i];
                if (!m || !m.pos) return false;
                plain.push({room: m.pos.roomName, x: m.pos.x, y: m.pos.y, fatigue: m.fatigue || 0});
            }
            const decision = typeof lt.movementDecision === 'function'
                ? lt.movementDecision(op, dest, plain)
                : lt.transitState(op, dest, plain);
            return !!decision.released;
        } catch (e) { return false; }
    }

    lowTowerTransit() {
        const creep = this.creep;
        if (!creep || !creep.memory) return false;
        const dest = creep.memory.destination;
        if (!dest) return false;
        if (!this.lowTowerWave(creep)) return false;
        if (!this.isSquadCommitted(creep)) return false;
        // Explicit sticky transit from commit through the crossing AND
        // the formation-reform window (mirrors
        // squadEngine.lowTowerTransitState). The leader landing first does
        // not end transit while mates are still crossing, a temporary
        // split at the exit does not end it, and the whole quad on the
        // arrival ring (depth 0-2) or inland but unformed does not end
        // it either: ending suppression there let a transient forecast
        // flip the squad to pullback/retreat and walk it back out the
        // door it just entered. Release only when the full quad is
        // together and safely inland, or when the low-tower sweep
        // confirms sustained failure (the op then goes away and
        // retireOrphan owns the wave). Remnants (<4 live) fall back to
        // normal retreat/remnant handling.
        const wave = this.squadForWave(creep);
        if (!wave || wave.length !== 4) return false;
        // Single authoritative hold (siegeLowTower.transitState, also used
        // by squadEngine): held until the full quad is in dest, inland
        // depth>=3 and formed, then released monotonically. No local
        // re-check here to alternate with the engine's decision.
        const move = this.lowTowerMovement(creep);
        if (move) return !!move.held;
        try {
            const lt = require('siegeLowTower');
            const op = (typeof Memory !== 'undefined' && Memory && Memory.targetRooms) ? Memory.targetRooms[dest] : null;
            if (!lt || !op || typeof lt.transitState !== 'function') return false;
            const plain = [];
            for (let i = 0; i < wave.length; i++) {
                const m = wave[i];
                if (!m || !m.pos) return false;
                plain.push({room: m.pos.roomName, x: m.pos.x, y: m.pos.y, fatigue: m.fatigue || 0});
            }
            return lt.transitState(op, dest, plain).held;
        } catch (e) { return false; }
    }

    // The shared authoritative decision (siegeLowTower.movementDecision).
    // squadEngine reaches the same verdict through transitState, so the
    // role and the engine cannot hold/release the same quad differently.
    lowTowerMovement(creep) {
        if (!creep || !creep.memory) return null;
        const dest = creep.memory.destination;
        if (!dest || !this.lowTowerWave(creep)) return null;
        try {
            const lt = require('siegeLowTower');
            if (!lt || typeof lt.movementDecision !== 'function') return null;
            const op = (typeof Memory !== 'undefined' && Memory && Memory.targetRooms) ? Memory.targetRooms[dest] : null;
            if (!op) return null;
            const wave = this.squadForWave(creep);
            const plain = [];
            for (let i = 0; i < wave.length; i++) {
                const m = wave[i];
                if (!m || !m.pos) continue;
                plain.push({room: m.pos.roomName, x: m.pos.x, y: m.pos.y, fatigue: m.fatigue || 0});
            }
            return lt.movementDecision(op, dest, plain);
        } catch (e) { return null; }
    }

    // Feed the shared bounded-recovery decision: a refused low-tower step is
    // either work (the blocker is being chipped) or a pure blocked hold.
    noteLowTowerStep(dest, chipped) {
        if (!dest || typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) return;
        const op = Memory.targetRooms[dest];
        if (!op) return;
        try {
            const lt = require('siegeLowTower');
            if (chipped) lt.noteWork(op, Game.time);
            else lt.noteBlocked(op, Game.time);
        } catch (e) { /* advisory; the decision still works without it */ }
    }

    // A committed low-tower straggler whose leader died (or whose
    // groupLeader went stale) must not fall through to solo fleeHome:
    // that shibMove competes with the engine catch-up and walks the
    // body away from dest. Reattach to a live wave mate (promoting one
    // if needed) so squadEngine owns the body again.
    rejoinLowTowerSquad(creep) {
        if (!creep || !creep.memory || creep.memory.leader) return false;
        if (!this.lowTowerWave(creep)) return false;
        if (creep.memory.groupLeader && typeof Game !== 'undefined' && Game.getObjectById
            && Game.getObjectById(creep.memory.groupLeader)) return false;
        if (typeof Game === 'undefined' || !Game || !Game.creeps) return false;
        const dest = creep.memory.destination || '';
        const opName = creep.memory.operation || '';
        let leader = null;
        const mates = [];
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (!c || c.id === creep.id || !c.memory || c.spawning || c.memory.recycling) continue;
            if ((c.memory.destination || '') !== dest || (c.memory.operation || '') !== opName) continue;
            const role = c.memory.role || '';
            const old = c.memory.oldRole || '';
            if (role !== 'longbowSquad' && role !== 'longbow' && old !== 'longbowSquad' && old !== 'longbow') continue;
            mates.push(c);
            if (c.memory.leader && !leader) leader = c;
        }
        if (!mates.length) return false;
        if (!leader) {
            mates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            leader = mates[0];
            leader.memory.leader = true;
            leader.memory.grouped = true;
            leader.memory.groupLeader = undefined;
            if (!leader.memory.squadMembers) leader.memory.squadMembers = [];
        }
        if (!leader.memory.squadMembers) leader.memory.squadMembers = [];
        if (leader.memory.squadMembers.indexOf(creep.id) < 0) leader.memory.squadMembers.push(creep.id);
        creep.memory.groupLeader = leader.id;
        creep.memory.grouped = true;
        creep.memory.squadListed = leader.id;
        creep.memory.leader = undefined;
        this.squad = null;
        return true;
    }

    // Contest bodies with no destination: park in the idle pool or recycle.
    retireContestOrphan() {
        const creep = this.creep;
        if (!creep || !contestOrphan(creep.memory)) return false;
        this.offerReuse(creep);
        return true;
    }

    // Dojo SB-24: a freshly spawned body boxed in by economy creeps (haulers,
    // labTech, shuttles) got an incomplete path, never reached the labs, and
    // the boost stall recycled it, so the quad left a body short. After a few
    // idle ticks next to our own spawn, ask each neighbouring non-squad creep
    // to step off. vacatePos refuses fast-filler seats, the hub anchor and
    // packed squads. A committed (sealed) wave jammed behind a working
    // economy creep on its way out (a wall builder stood in the 2-wide egress
    // for 500 ticks in the dojo) gets the same ask anywhere in the room.
    unjamSpawnApron() {
        const creep = this.creep;
        if (!creep || creep.spawning || !creep.room || !creep.pos) return false;
        // SB-64 low-tower transit invariant: a crossing squad is owned by
        // squadEngine. Unjam must not ask neighbours to step off mid-transit.
        if (this.lowTowerTransit()) return false;
        // Unreleased low-tower bodies are owned by musterStep for their own
        // move, but unjam may still ask NON-mate neighbours (mates, the
        // group leader and labTech are skipped below) to step off a jammed
        // spawn apron. Without this a muster body boxed in at spawn never
        // reaches the pad and the whole wave holds there for hundreds of
        // ticks; unjam issues no move for this creep, so musterStep below
        // still owns this creep's one move intent.
        const shape = siegeShape();
        const n = shape.trackJam(creep.memory, creep.pos.x, creep.pos.y, creep.room.name, Game.time);
        if (!shape.jamDue(n) || creep.fatigue > 0) return false;
        const spawns = creep.room.spawns || [];
        // Low-tower waves only unjam while still on the apron (range 1).
        const lowTower = this.lowTowerWave(creep);
        const apronRange = lowTower ? 1 : 2;
        let near = this.isSquadCommitted(creep);
        if (lowTower) near = false;
        for (let i = 0; !near && i < spawns.length; i++) {
            if (spawns[i] && spawns[i].my !== false && creep.pos.getRangeTo(spawns[i]) <= apronRange) { near = true; break; }
        }
        if (!near) return false;
        const mates = creep.pos.findInRange(FIND_MY_CREEPS, 1);
        let asked = 0;
        for (let i = 0; i < mates.length; i++) {
            const other = mates[i];
            if (!other || other.id === creep.id) continue;
            const role = other.memory && other.memory.role;
            if (role === 'longbow') continue;
            if (role === 'longbowSquad') continue;
            if (other.memory && creep.memory && other.memory.groupLeader && other.memory.groupLeader === creep.id) continue;
            if (other.memory && creep.memory && creep.memory.groupLeader && creep.memory.groupLeader === other.id) continue;
            if (this.lowTowerWave(other) && this.lowTowerWave(creep)
                && (other.memory.destination || '') === (creep.memory.destination || '')) continue;
            // Dojo SB-24 seed 5: a body waiting on a lab shoved the labTech that
            // carried its XZHO2 off the lab every time it came close, so the move
            // boost never landed and the body was recycled. The labTech is the
            // fill this body waits for; never ask it to step off.
            if (role === 'labTech') continue;
            if (vacatePos(other.pos, {reason: 'want', requester: creep, room: creep.room})) asked++;
        }
        if (asked && typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
            require('dojoDebug').dbg('squad', {phase: 'spawn-unjam', name: creep.name, asked: asked, x: creep.pos.x, y: creep.pos.y});
        }
        return asked > 0;
    }

    performRoleActions() {
        try {
        this.rememberSiegePos();
        // Arm before boost-park. A return to the lab pad used to move on the
        // raw prototype, then the role returned and the squad step never ran.
        // Low-tower / forming bodies arm too: their muster move must be
        // tracked so a later rank-0 move this tick is dropped, not doubled.
        if (this.creep.memory.grouped || this.creep.memory.leader || this.isSquadCommitted(this.creep)
            || this.lowTowerWave(this.creep)
            || (((this.creep.memory.misc && this.creep.memory.misc.waitFor) || 0) > 1)) {
            this.armQuadTrace(this.creep);
        }
        // Last tick's freeze must not count again if this tick shoots or moves.
        this.creep._siegeIdle = undefined;
        // Spawn-unjam first, then the muster/boost walk. Unjam issues no
        // move for this creep (it asks non-mate neighbours to step off),
        // so falling through still gives this creep exactly one move
        // intent: musterStep (unreleased low-tower) or tryToBoost below
        // returns true when it issues/holds that move, and form-up/engine
        // never runs after it. Returning on unjam alone starved the
        // primary walk: the neighbour stepped off, this creep stood still
        // for the tick, and a neighbour whose job takes it back to the
        // apron/lab tile blocked it again next tick (muster bodies held
        // at spawn for hundreds of ticks; boosted bodies slow to boost,
        // then cross with a tired body and hold at the door band).
        // After release the latch makes musterStep return false forever
        // and the engine owns the move.
        this.unjamSpawnApron();
        if (this.lowTowerMusterStep(this.creep)) return;
        if (this.creep.memory.idleMil) {
            idleMilitary.run(this.creep);
            return;
        }
        if (this.creep.memory.recycleAsk) {
            this.dropWaveWait(this.creep);
            return;
        }
        if (this.retireOrphan()) return;
        if (this.retireContestOrphan()) return;
        // An open claim is the whole tick. Muster, form-up, and a stall
        // used to run after tryToBoost and leave the creep on the pad.
        // One move per tick, and it is tryToBoost's. walkOpenClaim used to
        // run second and send the creep at the first unready lab.
        // Vacate/commit used to return before tryToBoost, so a fully
        // boosted body kept boosts.labs (dojo SB-24 r17 needed-boosts).
        if (this.creep.closeFinishedBoostClaim) this.creep.closeFinishedBoostClaim();
        const formHome = (this.creep.memory.misc && this.creep.memory.misc.formColony) || this.creep.memory.colony;
        if (this.vacateBoostPad(this.creep)) return;
        if (!this.creep.spawning && (!formHome || this.creep.room.name === formHome) && this.shouldAttemptBoost()) {
            if (this.creep.reserveWaveBoosts) this.creep.reserveWaveBoosts();
            const boosting = this.creep.tryToBoost();
            if (boosting) {
                // The lab walk owns the tick; the finally block heals.
                return;
            }
            // Leftover labs with nothing still owed must not skip the engine
            // once the wave is sealed (dojo SB-24 r17 s10 squad-still). An
            // uncommitted body still parks; the claim-clear is a separate fix.
            if (this.creepBoostOpen(this.creep) && !this.isSquadCommitted(this.creep)) return;
        }
        if (this.housekeeping()) {
            this.noteSiege(false);
            return;
        }
        if (this.creep.memory.grouped || this.creep.memory.leader) {
            this.syncQuadTrace(this.creep);
            if (this.creep.memory.leader) {
                this.handleLeader();
            } else {
                this.handleFollower();
            }
        } else {
            if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) this.syncQuadTrace(this.creep);
            this.handleSolo();
        }
        this.noteSiege(true);
        if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) this.noteDojoWatch(this.creep);
        } finally {
            // Move and heal are separate intents. Pack, slip, cross, and
            // retreat must not be the last word, and an early return must
            // not skip the heal. housekeeping heals first on the normal path
            // and stamps _healedTick; this block covers every early return
            // and skips a second call, so healSquad runs at most once per tick.
            if (this.creep && !this.creep.spawning && this._healedTick !== Game.time) {
                this._healedTick = Game.time;
                this.healSquad(this.creep);
            }
        }
    }

    // First 100 ticks after commit: remember the move that actually stuck.
    syncQuadTrace(creep) {
        // The wrapper is the move owner for the whole tick. Do not take it off
        // when the trace window closes, or a later moveTo overwrites the squad step.
        // The pre-boost arm already covered this tick for grouped/committed
        // squads; only the solo debug path still needs the first arm here.
        if (creep && creep._quadTraceOn === Game.time) return;
        this.armQuadTrace(creep);
    }

    armQuadTrace(creep) {
        if (!creep) return;
        // Role instance is per tick; the shared wrappers read it from here.
        // Updating _quadRole is the only per-tick work: the seven wrappers
        // themselves are bound once per creep object (see _quadWrapped
        // below), never rebound on later ticks.
        creep._quadRole = this;
        if (creep._quadTraceOn === Game.time) return;
        creep._quadTraceOn = Game.time;
        if (creep._quadWrapped) return;
        creep._quadWrapped = true;
        if (!creep._quadMoveOrig) creep._quadMoveOrig = {};
        for (let i = 0; i < QUAD_MOVE_NAMES.length; i++) {
            const name = QUAD_MOVE_NAMES[i];
            if (typeof creep._quadMoveOrig[name] !== 'function') {
                if (typeof creep[name] !== 'function') continue;
                creep._quadMoveOrig[name] = creep[name];
            }
            creep[name] = QUAD_MOVE_WRAPPERS[name];
        }
    }

    recordQuadMove(creep, via, target, rc, nested) {
        if (!creep || typeof Memory === 'undefined' || typeof Game === 'undefined') return;
        const debug = Memory.dojoDebug === true;
        // Common path: debug off and the body is not in a wave. The trace
        // window cannot be open, so skip the leader walk and the trace work.
        const waiting = !!(creep.memory && creep.memory.misc && creep.memory.misc.waitFor > 1);
        if (!debug && !waiting) return;
        // Outside the trace window do no trace bookkeeping at all: skip
        // trackDbg (via noteMoveSample) and skip the inQuadTraceWindow
        // leader walk. quadTraceActive is the cheap committed/window
        // check; followers without their own commitTick stay conservative
        // and confirm with inQuadTraceWindow below.
        if (!debug && !quadTraceActive(creep)) return;
        const sample = debug && this.noteMoveSample(creep);
        const tracing = waiting && this.inQuadTraceWindow(creep);
        if (!sample && !tracing) return;
        const pos = creep.pos;
        const aim = target && target.pos ? target.pos : target;
        const entry = {
            t: Game.time,
            name: creep.name || creep.id,
            path: creep._quadPath || via,
            issuer: creep._moveIssuer || creep._quadPath || via,
            reason: creep._moveReason || '',
            later: creep._moveLater ? 1 : 0,
            via: via,
            rc: rc,
            fat: creep.fatigue || 0,
            cx: pos ? pos.x : undefined,
            cy: pos ? pos.y : undefined,
            room: pos ? pos.roomName : undefined,
            moved: !!creep._dbgMoved,
        };
        if (typeof target === 'number') {
            entry.dir = target;
            if (sample) entry.tile = this.tileAhead(creep, target);
        } else if (aim && aim.x != null && aim.y != null) {
            entry.x = aim.x;
            entry.y = aim.y;
            entry.to = aim.roomName || undefined;
            if (sample && (!aim.roomName || !pos || aim.roomName === pos.roomName)) {
                entry.tile = this.tileAt(creep, aim.x, aim.y);
            }
        }
        if (tracing) Memory._quadMoveTrace = require('siegeSquad').pushQuadTrace(Memory._quadMoveTrace, entry, 400);
        const rec = trackDbg(creep);
        entry.moved = !!rec.moved;
        creep._dbgMoved = !!rec.moved;
        if (require('siegeSquad').winningMove(entry.later)) {
            rec.hadMove = true;
            rec.lastRc = rc === 0 ? 0 : rc;
            rec.lastFat = creep.fatigue || 0;
            rec.swap = require('siegeSquad').tileNoteHasCreep(entry.tile);
            rec.tileBlocked = require('siegeSquad').tileNoteBlocked(entry.tile);
            rec.tile = entry.tile || '';
            rec.path = entry.path;
            rec.via = via;
            rec.issuedCaller = entry.issuer || entry.path || via || '';
            const issuer = rec.issuedCaller;
            rec.labWait = !!(creep._labWait) || issuer === 'lab-wait' || issuer === 'hold';
        }
        const label = (entry.path || via) + ':' + via + (nested ? ' (inside)' : '');
        rec.sites.push(label);
        const rcNum = typeof rc === 'number' ? rc : undefined;
        if (require('siegeSquad').engineIntent(via, nested, rcNum, entry.later)) {
            rec.intents = (rec.intents || 0) + 1;
            if (typeof Game !== 'undefined') creep._movedThisTick = Game.time;
            if (rec.intents > 1) {
                this.raiseDojo(creep, 'multi-move', {kind: 'multi', count: rec.intents}, rec.sites.join(' | '));
            }
        }
        const edgeExit = !!(entry.dir && creep.pos && require('squadEngine').edgeExitStep(creep.pos.x, creep.pos.y, entry.dir));
        if (sample && entry.dir && entry.tile && entry.tile.indexOf('wall') !== -1 && !edgeExit) {
            this.raiseDojo(creep, 'dir-wall', {kind: 'dir-wall', blocks: [{kind: 'wall'}]}, entry.tile);
        } else if (sample && edgeExit && entry.tile && entry.tile.indexOf('wall') !== -1) {
            this.raiseDojo(creep, 'dir-wall', {kind: 'dir-wall', blocks: [{kind: 'wall'}], edgeExit: true}, entry.tile);
        }
        if (!sample) return;
        let info = null;
        try { info = require('pathUtils').getShibMove(creep); } catch (e) { info = null; }
        const found = info && info._dbg;
        require('dojoDebug').dbg('move', {
            name: entry.name,
            path: entry.path,
            issuer: entry.issuer,
            reason: entry.reason,
            later: entry.later,
            via: entry.via,
            rc: entry.rc,
            fat: entry.fat,
            moved: entry.moved,
            x: entry.cx,
            y: entry.cy,
            room: entry.room,
            tx: entry.x,
            ty: entry.y,
            to: entry.to,
            dir: entry.dir,
            tile: entry.tile,
            incomplete: found ? found.incomplete : undefined,
            len: found ? found.len : (info && info.path ? String(info.path).length : undefined),
            cost: found ? found.cost : undefined,
            bad: (creep.memory && creep.memory.badPathing) || 0,
        });
        if (found && found.incomplete && creep.memory && creep.memory.destination) {
            const tile = entry.tile || '';
            const stepOk = !!(entry.dir && tile.indexOf('wall') === -1);
            const towardDest = !!(entry.to && entry.to === creep.memory.destination);
            if (!stepOk && towardDest) {
                this.raiseDojo(creep, 'path-incomplete', {
                    kind: 'path', incomplete: true, squadDest: true,
                }, creep.memory.destination);
            }
        }
    }

    noteStuck(creep, rec) {
        if (!rec || !rec.stuck) return;
        if (rec.stuck.oscillate) {
            this.raiseDojo(creep, 'oscillate', {
                kind: 'oscillate', caller: rec.stuck.caller || '',
            }, rec.stuck.caller || '');
        } else {
            this.raiseDojo(creep, 'move-stuck', {
                kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false,
                streak: rec.stuck.streak || 0, blocked: !!rec.stuck.blocked, creepBlock: false,
                labWait: !!rec.labWait, hold: rec.stuck.path === 'lab-wait' || rec.stuck.via === 'lab-wait',
                boostOpen: require('siegeSquad').boostsPending(creep.memory),
            }, (rec.stuck.path || '') + ' ' + (rec.stuck.via || '') + ' ' + (rec.stuck.tile || ''));
        }
        rec.stuck = null;
    }


    // Squad creeps log every move while the flag is on. Others log a change,
    // or one stationary sample every 10 ticks.
    noteMoveSample(creep) {
        if (!creep || !creep.pos || typeof Game === 'undefined') return false;
        const rec = trackDbg(creep);
        creep._dbgMoved = !!rec.moved;
        this.noteStuck(creep, rec);
        if (creep.memory && creep.memory.role === 'longbowSquad') return true;
        const state = creep._dbgPhase || '';
        const stateChanged = creep._dbgLoggedState !== state;
        if (rec.moved || stateChanged || Game.time % 10 === 0) {
            creep._dbgLoggedState = state;
            return true;
        }
        return false;
    }


    raiseDojo(creep, code, view, detail) {
        if (typeof Memory === 'undefined' || Memory.dojoDebug !== true) return;
        const fault = require('siegeSquad').dojoFault(view || {kind: code});
        if (!fault) return;
        const leader = this.quadLeader(creep);
        require('dojoDebug').assertDojo(
            creep && (creep.name || creep.id),
            leader && leader.id,
            fault,
            detail || ''
        );
    }



    inQuadTraceWindow(creep) {
        if (!creep || !creep.memory || typeof Game === 'undefined' || !this.isSquadCommitted(creep)) return false;
        const wait = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (!(wait > 1)) return false;
        const leader = this.quadLeader(creep);
        const book = (leader && leader.memory) || creep.memory;
        if (!book.misc) book.misc = {};
        if (!book.misc.commitTick) book.misc.commitTick = Game.time;
        if (Game.time - book.misc.commitTick < 100) return true;
        // Keep dest-room decisions in the ring buffer. The 100-tick window
        // ended in W0N2 (~t865) so 0-def stalls at y=45 never showed up.
        const dest = book.destination || creep.memory.destination;
        return !!(dest && creep.pos && creep.pos.roomName === dest);
    }

    // Read the wave without touching squadMembers. getSquad rewrites that list.
    debugBodies(creep) {
        const out = [];
        const seen = Object.create(null);
        const add = (body) => {
            if (!body || !body.id || seen[body.id]) return;
            seen[body.id] = 1;
            out.push(body);
        };
        add(creep);
        let leader = creep;
        if (creep.memory && !creep.memory.leader && creep.memory.groupLeader && typeof Game !== 'undefined') {
            const found = Game.getObjectById(creep.memory.groupLeader);
            if (found) leader = found;
        }
        add(leader);
        const ids = (leader.memory && leader.memory.squadMembers) || [];
        for (let i = 0; i < ids.length; i++) {
            if (typeof Game === 'undefined') break;
            add(Game.getObjectById(ids[i]));
        }
        return out;
    }

    siegeTraceCreep(creep) {
        const mem = creep && creep.memory;
        if (!mem) return false;
        if (mem.role === 'longbow' || mem.role === 'longbowSquad') return true;
        return mem.operation === 'roomDenial' || mem.operation === 'stronghold';
    }

    noteSquad(creep, phase, reason) {
        if (typeof Memory === 'undefined' || Memory.dojoDebug !== true || !creep) return;
        const key = phase + '|' + (reason || '');
        if (creep._dbgPhase === key) return;
        creep._dbgPhase = key;
        const members = [];
        try {
            const wave = this.debugBodies(creep);
            for (let i = 0; i < wave.length; i++) {
                const m = wave[i];
                if (!m || !m.pos) continue;
                members.push({
                    name: m.name, x: m.pos.x, y: m.pos.y, room: m.pos.roomName,
                    hits: m.hits, max: m.hitsMax, fat: m.fatigue || 0,
                });
            }
        } catch (err) { /* snapshot must not change the move */ }
        const leader = this.quadLeader(creep);
        require('dojoDebug').dbg('squad', {
            phase: phase,
            reason: reason || '',
            squad: (leader && leader.id) || creep.id,
            dest: creep.memory && creep.memory.destination,
            members: members,
        });
    }



    tookSquadMove(creep) {
        return !!(creep && creep._movedThisTick === Game.time);
    }

    // Refuse a direction into a wall, a blocking structure, or a tired creep.
    moveOpen(creep, dir) {
        if (!dir || !creep || creep.fatigue || typeof creep.move !== 'function') return false;
        if (this.tookSquadMove(creep)) return false;
        const next = posAfterMove(creep.pos, dir);
        if (next && next.roomName === creep.pos.roomName) {
            const blocks = this.stepBlocks(creep, next);
            if (!require('siegeSquad').rawDirOpen(blocks)) return false;
        }
        creep.move(dir);
        creep._movedThisTick = Game.time;
        return true;
    }

    noteBoostLoss(creep) {
        if (!creep || !creep.memory) return;
        const boosted = creep.memory.hasBoosted && creep.memory.hasBoosted.length;
        const dest = creep.memory.destination;
        const live = !!(dest && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest]);
        this.raiseDojo(creep, 'boost-recycle', {
            kind: 'recycle', boosted: !!boosted, opLive: live, recycled: true,
        }, dest || '');
    }

    remnantHome(creep) {
        if (!this.isSquadCommitted(creep) || !creep || !creep.pos) return false;
        const wait = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const size = (creep.memory.misc && creep.memory.misc.committedSize) || wait;
        if (this.inHomeColony(creep)) return false;
        const members = this.squadForWave(creep);
        let live = 0;
        for (let i = 0; i < members.length; i++) {
            if (members[i] && !members[i].spawning) live++;
        }
        const dest = creep.memory && creep.memory.destination;
        const inDest = !!(dest && creep.room && creep.room.name === dest);
        const overmatched = this.incomingExceedsSurvival(creep, members, 0);
        if (!require('siegeSquad').remnantGoesHome(wait, size, live, false, inDest, overmatched)) return false;
        this.noteSquad(creep, 'abort', 'remnant ' + live);
        const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        if (!creep.memory.misc) creep.memory.misc = {};
        creep.memory.misc.remnantHome = 1;
        this.writeSquadIntent(creep, 'retreat');
        if (home && creep.pos.roomName !== home) {
            return false;
        } else if (creep.recycleCreep) {
            this.noteBoostLoss(creep);
            creep.recycleCreep();
        }
        return true;
    }

    // Deleted. squadEngine is the only writer. A second step here used to
    // override the formation move in the same tick.
    homeExit() {
        return false;
    }

    // Position only. Death reads it after the creep is gone. Not Memory.
    rememberSiegePos() {
        try {
            // Quad-trace bookkeeping only inside the trace window (or
            // with dojoDebug on); siegeLog position memory always runs.
            // Followers without their own commitTick confirm via
            // inQuadTraceWindow so expired leader windows skip trackDbg.
            const mem = this.creep && this.creep.memory;
            const followerNoTick = !!(mem && mem.groupLeader && !mem.leader
                && !(typeof Memory !== 'undefined' && Memory.dojoDebug === true)
                && !(mem.misc && mem.misc.commitTick != null));
            if (quadTraceActive(this.creep) && (!followerNoTick || this.inQuadTraceWindow(this.creep))) {
                trackDbg(this.creep);
            }
            siegeLog.rememberCreep(this.creep);
        } catch (e) {
            if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
                require('dojoDebug').dbg('errors', {
                    module: 'role.longbowSquad',
                    message: e && (e.message || String(e)),
                    stack: e && e.stack,
                });
            }
        }
    }

    // Leader or solo, once per tick. Does not move or shoot.
    noteSiege(inFight) {
        try {
            this.noteSiegeInner(inFight);
        } catch (e) {
            if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
                require('dojoDebug').dbg('errors', {
                    module: 'role.longbowSquad',
                    message: e && (e.message || String(e)),
                    stack: e && e.stack,
                });
            }
        }
    }

    noteSiegeInner(inFight) {
        const creep = this.creep;
        const mem = creep && creep.memory;
        if (!mem || (mem.groupLeader && !mem.leader)) return;
        const op = mem.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return;
        const dest = mem.destination;
        if (!dest) return;
        const roomName = creep.room && creep.room.name;
        const colony = (mem.misc && mem.misc.formColony) || mem.colony;
        const waitFor = (mem.misc && mem.misc.waitFor) || 0;
        const committed = !!(mem.initialFormUp || (mem.misc && mem.misc.sealed));
        const solo = !(waitFor > 1);
        const goingHome = !!(mem.retreating || (mem.misc && (mem.misc.intent === 'retreat'
            || mem.misc.remnantHome)));
        if (roomName === dest) this.noteDojoCombat(creep, false);
        if (roomName && colony && roomName !== colony && roomName !== dest && !goingHome) {
            this.noteSquad(creep, 'transit', roomName);
        }
        if (roomName === dest) {
            // Enter is the approach, before the cross. Inside the room it
            // does not come back; a stale enter label becomes engage.
            const sqPhase = mem.sq && mem.sq.phase;
            const logged = creep._dbgPhase || '';
            const leaving = goingHome || sqPhase === 'retreat' || sqPhase === 'exit-cross';
            if (!leaving && logged.indexOf('enter') === 0) this.noteSquad(creep, 'engage', dest);
        } else if (dest && roomName && !goingHome && (creep._dbgPhase || '').indexOf('retreat') !== 0
            && (creep._dbgPhase || '').indexOf('enter') !== 0) {
            if (mem.misc && mem.misc.remnantHome) {
                this.noteSquad(creep, 'abort', 'remnant');
            } else {
                const sqPhase = mem.sq && mem.sq.phase;
                if (!sqPhase || sqPhase === 'travel' || sqPhase === 'exit-cross') this.noteSquad(creep, 'enter', dest);
            }
        }
        if ((committed || solo) && colony && roomName && roomName !== colony && roomName !== dest) {
            siegeLog.noteLaunch(dest, op, Game.time);
            const live = typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
            if (live && !live.launchTick && (live.type === 'roomDenial' || live.type === 'stronghold')) {
                live.launchTick = Game.time;
            }
        }
        if (creep._siegeSampleTick === Game.time) {
            siegeLog.noteWork(dest, op, creep._siegeHps || 0, creep._siegeInc || 0);
        }
        if (inFight && roomName === dest) this.noteSiegeDamage(dest, op);
        let reason = '';
        if (creep._siegeIdle === 'cannotTank') reason = 'cannotTank';
        else if (mem.moveBlocked === Game.time) reason = 'moveBlocked';
        else if (!committed && waitFor > 1) {
            if (mem.needsRenewal) reason = 'renew';
            else if (mem.misc && mem.misc.boostWaitTick) reason = 'boostWait';
            else reason = 'forming';
        } else if (mem.needsRenewal && roomName !== dest) {
            reason = 'renew';
        }
        if (reason) siegeLog.noteIdle(dest, op, reason);
    }

    noteSiegeDamage(dest, op) {
        const creep = this.creep;
        const room = creep.room;
        if (!room || typeof room.getEventLog !== 'function') return;
        let events;
        try {
            events = room.getEventLog();
        } catch (e) {
            return;
        }
        if (!events || !events.length) return;
        const ids = Object.create(null);
        if (creep.id) ids[creep.id] = 1;
        const members = creep.memory.squadMembers;
        if (members) {
            for (let i = 0; i < members.length; i++) {
                if (members[i]) ids[members[i]] = 1;
            }
        }
        const dmg = siegeLog.sumDamage(events, ids);
        if (dmg > 0) siegeLog.noteDamage(dest, op, dmg);
    }

    noteSiegeFormed(creep, members) {
        try {
            this.noteSiegeFormedInner(creep, members);
        } catch (e) { /* recorder must not change the fight */ }
    }

    noteSiegeFormedInner(creep, members) {
        const mem = creep && creep.memory;
        if (!mem) return;
        const op = mem.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return;
        const dest = mem.destination;
        if (!dest) return;
        const bodies = [];
        const list = members || [];
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].body) bodies.push(list[i].body);
        }
        siegeLog.noteFormed(dest, op, Game.time, siegeLog.boostCode(bodies));
    }

    housekeeping() {
        // Leader (or a solo) only. Followers read the same heap prediction.
        this.observeTowerHabits();
        // Heal before a rampart fight returns. A pullback's only job is to
        // restore hits; rampart pathing must not spend the tick or the move.
        // The stamp makes performRoleActions' finally block skip its own call.
        if (this.creep && !this.creep.spawning) {
            this._healedTick = Game.time;
            this.healSquad(this.creep);
        }
        const waitFor = this.creep.memory.misc && this.creep.memory.misc.waitFor;
        const pulling = this.creep.memory.misc && this.creep.memory.misc.intent === 'pullback';
        if (!pulling && !(waitFor > 1) && this.creep.fightFromRampart()) return true;
        this.creep.formSquad();
        if (this.lowTowerWave(this.creep)) {
            this.dropLowTowerBoosts(this.creep);
        } else if (this.creep.reserveWaveBoosts) {
            this.creep.reserveWaveBoosts();
        }
        if (this.shouldAttemptBoost() && this.creep.tryToBoost()) {
            // Solos stay in boost. Uncommitted waitFor still has to run
            // holdForWave so bind/commit/abort can fire while bodies sit at labs.
            if (!(waitFor > 1) || this.isSquadCommitted(this.creep)) return true;
        }
        // A finished body must not keep a stand or the wait ring. That walk
        // is this tick's intent; falling through to assemble file:move was
        // r18's remaining multi-move. holdForWave runs next tick.
        if (this.vacateBoostPad(this.creep)) return true;
        return false;
    }

    // One observer per squad. Event-log reads stay inside observeAttackRoom.
    observeTowerHabits() {
        const creep = this.creep;
        if (creep.memory.groupLeader && !creep.memory.leader) return;
        const dest = creep.memory && creep.memory.destination;
        if (!dest) return;
        const room = Game.rooms[dest];
        if (!room) return;
        const squad = this.squadForWave(creep);
        let engaged = creep.pos.roomName === dest;
        for (let i = 0; i < squad.length && !engaged; i++) {
            const member = squad[i];
            if (member && member.pos && member.pos.roomName === dest) engaged = true;
        }
        if (!engaged && this.onDestFacingExit(creep, dest)) engaged = true;
        if (!engaged) return;
        const friends = this.habitFriendlies(dest);
        attackIntel.observeAttackRoom(room, friends);
        try {
            require('defenderModel').observe(room, friends);
        } catch (e) { /* a bad sample must not break the fight */
        }
    }

    habitFriendlies(dest) {
        const room = dest && Game.rooms[dest];
        // Combat builds this list anyway. Don't force the lodash scan just to aim.
        if (room && room._friendlyCreeps && room._friendlyCreeps.length) return room._friendlyCreeps;
        const squad = this.squadForWave(this.creep);
        const out = [];
        for (let i = 0; i < squad.length; i++) {
            const member = squad[i];
            if (member && member.pos && member.pos.roomName === dest) out.push(member);
        }
        return out;
    }

    // Confident tower habit only. Null keeps the exit self-heal and healInRange.
    predictedTowerTarget(creep) {
        const dest = creep.memory && creep.memory.destination;
        if (!dest || !Game.rooms[dest]) return null;
        if (creep.pos.roomName !== dest && !this.onDestFacingExit(creep, dest)) return null;
        return attackIntel.predictTowerTarget(Game.rooms[dest], this.habitFriendlies(dest));
    }

    // Close heal does not consume the ranged-attack slot. A damaged ally at
    // range 2–3 is rangedHeal even for a ranged body: retreat and pullback
    // were skipping that shot, so the heal log stayed 0.
    preHealFocus(creep, focus) {
        if (!focus || !focus.pos || !creep.hasActiveBodyparts(HEAL)) return false;
        if (focus.pos.roomName !== creep.pos.roomName) return false;
        const range = creep.pos.getRangeTo(focus);
        if (range > 3) return false;
        let rc = -1;
        if (range <= 1) {
            rc = creep.heal(focus);
            creep._closePreHeal = true;
        } else {
            const hurt = focus.hits < focus.hitsMax;
            if (!hurt && creep.hasActiveBodyparts(RANGED_ATTACK)) return false;
            rc = creep.rangedHeal(focus);
        }
        creep._healRc = rc;
        if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
            let parts = 0;
            try { parts = creep.getActiveBodyparts(HEAL); } catch (e) { parts = 0; }
            try {
                require('dojoDebug').dbg('heal', {
                    name: creep.name, rc: rc, parts: parts, range: range,
                    target: focus.name || focus.id,
                });
            } catch (e2) { /* log only */ }
        }
        return rc === 0 || rc === (typeof OK !== 'undefined' ? OK : 0);
    }

    // Duos and quads share this. In the destination room one plan covers the
    // four bodies. Outside it, a confident habit still pre-heals and
    // healInRange remains the fallback.
    // Lowest squadmate in range 3, every phase. Range 1 is heal(); 2–3 is
    // rangedHeal. A damaged 2×2 was skipping this while the intent was retreat.
    squadMateHeal(creep) {
        if (!creep || !creep.pos || !creep.hasActiveBodyparts(HEAL)) return false;
        const squad = this.squadForWave(creep);
        const plain = [];
        for (let i = 0; i < squad.length; i++) {
            const member = squad[i];
            if (!member || !member.pos) continue;
            plain.push({
                name: member.name, x: member.pos.x, y: member.pos.y, room: member.pos.roomName,
                hits: member.hits, hitsMax: member.hitsMax, creep: member,
            });
        }
        const action = require('squadHeal').squadHealAction({
            x: creep.pos.x, y: creep.pos.y, room: creep.pos.roomName,
        }, plain);
        if (!action) return false;
        let target = null;
        for (let i = 0; i < plain.length; i++) {
            if (plain[i].name === action.name) target = plain[i].creep;
        }
        if (!target) return false;
        return this.preHealFocus(creep, target);
    }

    healSquad(creep) {
        // One heal intent per creep per tick. The early-return paths and the
        // finally block both reach here, and a second call overwrote the first.
        if (creep._healTick === Game.time) return;
        creep._healTick = Game.time;
        if (this.squadMateHeal(creep)) return;
        const dest = creep.memory && creep.memory.destination;
        const oldTank = typeof Memory !== 'undefined' && Memory._siegeOldTank;
        if (dest && creep.pos.roomName === dest && !oldTank && this.allocateGroupHeal(creep)) return;
        const focus = this.predictedTowerTarget(creep);
        if (focus && this.preHealFocus(creep, focus)) return;
        if (this.shouldPreHeal(creep) && creep.hasActiveBodyparts(HEAL)) {
            creep.heal(creep);
            creep._closePreHeal = true;
            return;
        }
        creep.healInRange(this.room.hostileCreeps.length || this.room.hostileStructures.length);
    }

    // One ranking per squad per tick, cached on the leader. Confident tower
    // habit puts that body first. Otherwise the score is predicted incoming
    // (tower dump plus local creep damage, after a friendly rampart)
    // plus tough-unfolded hits already missing. The creep term is the same
    // model as the retreat: in range, or a fresh melee that can step in.
    groupHealPlan(creep) {
        const leader = creep.memory.leader ? creep : Game.getObjectById(creep.memory.groupLeader);
        const anchor = leader || creep;
        if (anchor._healPlanTick === Game.time) return anchor._healPlan;
        const dest = anchor.memory && anchor.memory.destination;
        const squad = this.squadForWave(anchor);
        const towers = this.liveHostileTowers();
        const blocked = closeBlocked(creep.room);
        const rows = [];
        for (let i = 0; i < squad.length; i++) {
            const member = squad[i];
            if (!member || !member.pos || member.pos.roomName !== dest) continue;
            const rampart = member.pos.checkForRampart && member.pos.checkForRampart();
            let soak = 0;
            if (rampart && rampart.hits > 0 && (rampart.my
                || (rampart.owner && FRIENDLIES.includes(rampart.owner.username)))) {
                soak = rampart.hits;
            }
            const modeled = this.modeledTowers(anchor, squad);
            const tower = (modeled && modeled[i] != null) ? modeled[i] : this.liveTowerDumpAt(member.pos, towers);
            const creepDmg = creepDamageAt(member.pos.x, member.pos.y, member.pos.roomName, this.adjustedThreats(creep.room), true, blocked);
            const incoming = afterRampart(tower + creepDmg, soak, soak > 0);
            const lost = unfoldedLostHits(member.body);
            const ratio = member.hitsMax ? member.hits / member.hitsMax : 1;
            rows.push({creep: member, score: incoming + lost, ratio: ratio});
        }
        rows.sort(function (a, b) {
            if (b.score !== a.score) return b.score - a.score;
            return a.ratio - b.ratio;
        });
        const eyes = creep.pos && creep.pos.roomName === dest ? creep : anchor;
        const focus = this.predictedTowerTarget(eyes);
        const plan = {rows: rows, focus: focus || null};
        anchor._healPlan = plan;
        anchor._healPlanTick = Game.time;
        return plan;
    }

    // Close heal first so a ranged body keeps rangedAttack. A pure healer
    // may still rangedHeal the same focus. Returns true when the heal slot
    // is settled for this tick.
    allocateGroupHeal(creep) {
        if (!creep.hasActiveBodyparts(HEAL)) return false;
        const plan = this.groupHealPlan(creep);
        if (!plan) return false;
        // A parked or wounded squad heals the lowest body in range. A healthy
        // tower focus must not spend the heal while squadmates sit at low hits.
        let wounded = null;
        let woundedRatio = 1;
        const hurt = plan.rows || [];
        for (let i = 0; i < hurt.length; i++) {
            const row = hurt[i];
            if (!row || !row.creep || !row.creep.pos || row.creep.hits >= row.creep.hitsMax) continue;
            if (creep.pos.getRangeTo(row.creep) > 1) continue;
            if (row.ratio < woundedRatio) {
                woundedRatio = row.ratio;
                wounded = row.creep;
            }
        }
        if (wounded && this.preHealFocus(creep, wounded)) return true;
        if (plan.focus && this.preHealFocus(creep, plan.focus)) return true;
        let best = null;
        let bestScore = -1;
        const rows = plan.rows || [];
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            if (!row || !row.creep || !row.creep.pos) continue;
            if (creep.pos.getRangeTo(row.creep) > 1) continue;
            if (row.score > bestScore) {
                bestScore = row.score;
                best = row.creep;
            }
        }
        if (best && bestScore > 0 && this.preHealFocus(creep, best)) return true;
        if (creep.hasActiveBodyparts(RANGED_ATTACK)) {
            if (plan.focus || bestScore > 0) return true;
            return false;
        }
        let far = null;
        let farScore = -1;
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            if (!row || !row.creep || !row.creep.pos) continue;
            const range = creep.pos.getRangeTo(row.creep);
            if (range <= 1 || range > 3) continue;
            if (row.score > farScore) {
                farScore = row.score;
                far = row.creep;
            }
        }
        if (far && farScore > 0 && this.preHealFocus(creep, far)) return true;
        return false;
    }

    // 1 until a habit is confident. Retreat does not use this.
    towerShare(member) {
        const dest = this.creep.memory && this.creep.memory.destination;
        if (!dest || !member || !member.pos || member.pos.roomName !== dest) return 1;
        const room = Game.rooms[dest];
        if (!room) return 1;
        return attackIntel.towerDamageShare(room, member, this.habitFriendlies(dest));
    }

    // A claim is a walk to that lab. Muster and form-up do not override it.
    // boostAttempt and committed used to return false while labs.XZH2O was
    // still set, so the creep finished the tick on the muster path.
    creepBoostOpen(creep) {
        if (this.lowTowerWave(creep)) {
            this.dropLowTowerBoosts(creep);
            return false;
        }
        // Live body counts let a leftover row for a part this body lacks
        // (healer, XZH2O) close instead of holding the wave open.
        let counts;
        let boostedParts;
        const body = creep && creep.body;
        if (body && body.length) {
            counts = {};
            boostedParts = {};
            for (let i = 0; i < body.length; i++) {
                const t = body[i] && body[i].type;
                if (!t) continue;
                counts[t] = (counts[t] || 0) + 1;
                if (body[i].boost) boostedParts[t] = 1;
            }
        }
        return require('module.boostClaim').boostStillOpen(creep && creep.memory, counts, boostedParts);
    }

    // Low-tower waves are unboosted by design.
    lowTowerWave(creep) {
        if (!creep || !creep.memory) return false;
        try {
            const lt = require('siegeLowTower');
            if (typeof lt.isLowTowerCreep === 'function') return lt.isLowTowerCreep(creep);
            return lt.isLowTowerWave(creep.memory.destination);
        } catch (e) {
            return false;
        }
    }

    dropLowTowerBoosts(creep) {
        if (!creep || !creep.memory) return;
        creep.memory.boosts = undefined;
        creep.memory.neededBoosts = undefined;
    }

    // Released latch: top-level memory, survives misc clearing and a dead
    // mate. Once set, musterStep returns false forever for this body.
    lowTowerReleased(creep) {
        if (!creep || !creep.memory) return false;
        return !!creep.memory.lowTowerReleased;
    }

    // An unreleased low-tower body is owned by this step. It walks to the
    // muster pad or holds there, and always returns true so no other path
    // issues a move this tick, including spawning and hold ticks. Once
    // every waitFor body is alive, spawned and within muster range, the
    // whole wave is bound and marked released/committed in this same
    // tick and this step holds for the rest of the tick; next tick the
    // latch makes it return false for good, so a dead member never
    // reopens the muster.
    lowTowerMusterStep(creep) {
        if (!creep || !creep.memory) return false;
        if (!this.lowTowerWave(creep)) return false;
        if (this.lowTowerReleased(creep)) return false;
        if (this.isSquadCommitted(creep)) return false;
        this.dropLowTowerBoosts(creep);
        if (creep.spawning || !creep.pos || !creep.room) return true;
        let pad = null;
        try {
            pad = this.findLowTowerMusterPos(creep);
        } catch (e) {
            pad = null;
        }
        if (!pad) return true;
        const mates = this.sameWaveLiveInRoom(creep);
        if (this.lowTowerReleaseReady(creep, pad, mates)) {
            const keep = this.bindLowTowerWave(creep, mates);
            const releaseMates = (keep && keep.length) ? keep.slice()
                : (mates && mates.length ? mates.slice() : [creep]);
            try { require('siegeSquad').markWaveReleased(releaseMates); } catch (e) { /* marked below */ }
            try { this.commitSquad(creep); } catch (e) { /* marked above */ }
            try { require('siegeSquad').markWaveReleased(releaseMates); } catch (e) { /* already marked */ }
            return true;
        }
        const range = 2;
        if (creep.pos.getRangeTo(pad) <= range) return true;
        if (typeof creep.shibMove !== 'function') return true;
        creep._lowTowerMusterTick = Game.time;
        creep._moveIssuer = 'lowtower-muster';
        creep.shibMove(pad, {range: range, forceSolo: true});
        return true;
    }

    // Bind the muster bodies into one squad: waitFor stay, extras are parked
    // or recycled. Unboosted wave, so none of the boost-wait logic applies.
    bindLowTowerWave(creep, mates) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const list = mates && mates.length ? mates : [creep];
        if (list.length < 2) return list;
        const split = require('siegeSquad').splitWave(list, waitFor);
        this.forceWaveGroup(split.keep);
        for (let i = 0; i < split.extras.length; i++) {
            const extra = split.extras[i];
            if (!extra) continue;
            if (!idleMilitary.park(extra)) {
                if (extra.ungroupFromSquad) extra.ungroupFromSquad();
                if (extra.recycleCreep) extra.recycleCreep();
            }
        }
        return split.keep;
    }

    // Every waitFor body is alive and within muster range of the pad.
    // Spawning bodies count as not ready. Pure check lives in siegeSquad.
    lowTowerReleaseReady(creep, pad, mates) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const list = mates && mates.length ? mates : this.sameWaveLiveInRoom(creep);
        const ranges = [];
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m || !m.pos) continue;
            const range = (!m.spawning && pad) ? m.pos.getRangeTo(pad) : null;
            ranges.push(range);
        }
        let maxRange = 2;
        try {
            const hold = require('siegeSquad').musterHoldRange();
            if (typeof hold === 'number' && hold >= 0) maxRange = hold;
        } catch (e) { /* default 2 */ }
        // Extra same-wave bodies must not block release forever: bind
        // parks them, but only after release. Judge readiness on the
        // closest waitFor bodies; a farther extra is parked at bind.
        if (waitFor > 0 && ranges.length > waitFor) {
            ranges.sort(function (a, b) {
                if (a == null && b == null) return 0;
                if (a == null) return 1;
                if (b == null) return -1;
                return a - b;
            });
            ranges.length = waitFor;
        }
        return require('siegeSquad').musterReleaseReady(waitFor, ranges, maxRange);
    }

    // Reachable muster area for low-tower waves: a walkable pad away from
    // spawns (and labs), with a full 3x3 open so range-2 holds four bodies
    // without squeezing onto one tile. Creeps are ignored when testing
    // tiles, so bodies standing on the pad do not flip it tick to tick.
    findLowTowerMusterPos(creep) {
        if (!creep || !creep.room) return null;
        const room = creep.room;
        const cacheKey = room.name + ':lt';
        const cached = musterCache[cacheKey];
        if (cached && cached.tick + MUSTER_CACHE_TTL > Game.time) {
            const pos = new RoomPosition(cached.x, cached.y, room.name);
            if (!pos.checkForImpassible(false, true)) return pos;
        }
        const spawns = [];
        const roomSpawns = room.spawns || [];
        for (let i = 0; i < roomSpawns.length; i++) {
            try {
                if (roomSpawns[i].my) spawns.push(roomSpawns[i]);
            } catch (e) { /* ignore */ }
        }
        let origin = null;
        if (spawns.length) {
            let x = 0;
            let y = 0;
            for (let i = 0; i < spawns.length; i++) {
                x += spawns[i].pos.x;
                y += spawns[i].pos.y;
            }
            origin = {x: Math.round(x / spawns.length), y: Math.round(y / spawns.length)};
        } else if (room.storage) {
            origin = {x: room.storage.pos.x, y: room.storage.pos.y};
        } else if (creep.pos) {
            origin = {x: creep.pos.x, y: creep.pos.y};
        } else {
            origin = {x: 25, y: 25};
        }
        const terrain = room.getTerrain();
        const seen = Object.create(null);
        const blocked = (x, y) => {
            const key = x + ',' + y;
            if (key in seen) return seen[key];
            let v = true;
            if (x >= 1 && x <= 48 && y >= 1 && y <= 48
                && terrain.get(x, y) !== TERRAIN_MASK_WALL
                && !new RoomPosition(x, y, room.name).checkForImpassible(false, true)) {
                v = false;
            }
            seen[key] = v;
            return v;
        };
        const cheby = (ax, ay, bx, by) => Math.max(Math.abs(ax - bx), Math.abs(ay - by));
        const spawnDist = (x, y) => {
            let best = 99;
            for (let i = 0; i < spawns.length; i++) {
                const d = cheby(x, y, spawns[i].pos.x, spawns[i].pos.y);
                if (d < best) best = d;
            }
            return best;
        };
        const labs = room.labs || [];
        const labDist = (x, y) => {
            let best = 99;
            for (let i = 0; i < labs.length; i++) {
                if (!labs[i] || !labs[i].pos) continue;
                const d = cheby(x, y, labs[i].pos.x, labs[i].pos.y);
                if (d < best) best = d;
            }
            return best;
        };
        let pad = null;
        try {
            pad = require('siegeSquad').pickLowTowerPad(origin, blocked, spawnDist, labDist);
        } catch (e) {
            pad = null;
        }
        if (!pad) {
            try {
                pad = this.findBoostWaitPos(creep);
            } catch (e) {
                pad = null;
            }
            if (pad) musterCache[cacheKey] = {x: pad.x, y: pad.y, tick: Game.time};
            return pad;
        }
        musterCache[cacheKey] = {x: pad.x, y: pad.y, tick: Game.time};
        return new RoomPosition(pad.x, pad.y, room.name);
    }

    pendingBoostWalk(creep) {
        return this.creepBoostOpen(creep);
    }

    walkOpenClaim(creep) {
        const boosts = creep.memory && creep.memory.boosts;
        const requested = boosts && boosts.requestedBoosts;
        const labs = boosts && boosts.labs;
        if (!requested || !labs || !creep.pos) return false;
        const has = creep.memory.hasBoosted || [];
        let lab = null;
        for (const key in requested) {
            const row = requested[key];
            const boost = row && (row.boost || key);
            if (!boost || has.indexOf(boost) >= 0) continue;
            const id = labs[key];
            const found = id && Game.getObjectById(id);
            if (found) { lab = found; break; }
        }
        if (!lab || !creep.moveNearLab) return false;
        return creep.moveNearLab(lab, 1);
    }

    shouldAttemptBoost() {
        const creep = this.creep;
        if (this.lowTowerWave(creep)) {
            this.dropLowTowerBoosts(creep);
            return false;
        }
        const waitFor = creep.memory.misc && creep.memory.misc.waitFor;
        if (!(waitFor > 1)) return true;
        if (this.isSquadCommitted(creep) && !this.creepBoostOpen(creep)) return false;
        if (creep.memory.boostAttempt && !this.creepBoostOpen(creep)) return false;
        // Each body boosts as soon as it is alive. Commit still waits until
        // the wave is together. Waiting for waveAssembled left the labs
        // reserved and the creeps at the muster pad.
        if (creep.memory.needsRenewal && this.waveAssembled(creep)) creep.memory.needsRenewal = undefined;
        return true;
    }

    handleLeader() {
        const creep = this.creep;
        if (this.lowTowerWave(creep) && !this.lowTowerReleased(creep) && !this.isSquadCommitted(creep)) {
            this.lowTowerMusterStep(creep);
            return;
        }

        // Snake trail for duo followers: every tick we publish where we currently
        // are, so the follower can step into the tile we're about to vacate.
        // Writing this BEFORE move logic means the value reflects the leader's
        // pre-move position regardless of tick processing order.
        creep.memory.lastPos = {x: creep.pos.x, y: creep.pos.y, roomName: creep.pos.roomName};
        this.recordSquadSiegeDeparture(creep);

        // Resolve the leader's squad once per tick. getSquad() prunes dead IDs;
        // reuse that result below so the same members are not looked up twice.
        let squad = this._leaderSquadTick === Game.time ? this._leaderSquad : null;
        if (!squad) {
            squad = this.getSquad();
            this._leaderSquadTick = Game.time;
            this._leaderSquad = squad;
        }

        // ensure all creeps in the squad have the same operation, and set followers to have the leaders operation
        if (creep.memory.operation) {
            const squadOperation = creep.memory.operation;
            for (const member of squad) {
                if (member.memory.operation !== squadOperation) {
                    member.memory.operation = squadOperation;
                }
            }
        }

        const fullSquad = squad.concat(creep);
        this.adoptDuoIfQuadRemnant(creep);
        this.rememberQuadAnchor(creep, fullSquad);
        if (creep.memory.quadSnake && this.isFormationPacked(fullSquad, creep)
            && !this.squadSplitAcrossDest(creep)) {
            this.clearQuadSnake(creep);
        }

        if (this.quadSafeHold(creep)) {
            creep.memory.target = undefined;
            creep.memory.quadWiden = undefined;
            if (creep.memory.squadBreach) creep.memory.squadBreach = undefined;
            this.goSetupPad(creep);
        }

        // Committed waitFor remnant with no living members: dest 25,25 is a solo hop.
        // Uncommitted empty leaders must fall through to holdForWave (bind/abort).
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (waitFor > 1 && !squad.length && creep.memory.destination !== creep.room.name
            && this.isSquadCommitted(creep)) {
            creep.fleeHome(true);
            return;
        }

        // A destroyed target (tower just killed) must not stay the squad
        // goal: clear it (and any breach pin on it) so selection below
        // advances to the next hostile structure/creep instead of keeping
        // the engine goal on a gone tower tile.
        if (creep.memory.target && !Game.getObjectById(creep.memory.target)) {
            creep.memory.target = undefined;
            creep.memory.quadWiden = undefined;
            if (creep.memory.squadBreach && !Game.getObjectById(creep.memory.squadBreach)) {
                creep.memory.squadBreach = undefined;
            }
        }

        const pinnedBreach = this.pinnedSquadBreach(creep);
        if (pinnedBreach) {
            this.applyBreachTarget(creep, pinnedBreach);
        } else if (this.holdSiegeStick(creep)) {
            // The flush structure stays the shot. A closer creep does not take it.
        } else if (creep.memory.operation === 'stronghold' && creep.pickStrongholdTarget) {
            const bunker = creep.pickStrongholdTarget();
            if (bunker) creep.memory.target = bunker.id;
            else if (creep.memory.target) creep.memory.target = undefined;
        } else {
            let hostile = null;
            if (this.room.hostileCreeps.length || this.room.hostileStructures.length) {
                hostile = creep.findClosestEnemy(false, false);
            }
            if (!hostile && creep.memory.destination === creep.room.name) {
                try { hostile = require('squadEngine').destCombatTarget(this.room || creep.room); }
                catch (e) { hostile = null; }
            }
            if (hostile) creep.memory.target = hostile.id;
            else if (creep.memory.target) creep.memory.target = undefined;
        }

        // Breach a border wall (exit, 1 tile, barriers) or widen a 1-tile hole
        // before firing, or mass-attack punches a gap the 2×2 still cannot fit.
        // Once a formation-sized hole exists and we can tank, stop pinning the
        // fire target to leftover wall so dest combat can walk through.
        if (creep.memory.destination === creep.room.name && !pinnedBreach) {
            if (this.entryInward(creep.pos)) {
                const needBreach = !this.canTankLiveTowers(creep) || !this.hasOpenFormationGap(creep);
                if (needBreach) {
                    const barrier = this.pickBorderBreachTarget(creep, this.isQuad(creep) ? 2 : 1);
                    if (!this.applyBreachTarget(creep, barrier) && creep.memory.quadWiden) {
                        creep.memory.quadWiden = undefined;
                    }
                } else if (creep.memory.quadWiden) {
                    creep.memory.quadWiden = undefined;
                }
            } else if (this.isQuad(creep) && this.isFormationPacked(fullSquad, creep)) {
                if (!this.pickQuadWidenTarget(creep, true) && creep.memory.quadPathBlocked) {
                    this.pickQuadWidenTarget(creep, false);
                }
            }
        }

        // Combat actions first — range-aware mass-vs-focused decision
        this.fireSquadCombat(creep);

        this.updateOrientation(creep);

        const forming = !this.isSquadCommitted(creep)
            && (creep.memory.misc && creep.memory.misc.waitFor > 1);

        // One intent. Incoming damage does not write a second retreat flag.
        if (!forming && this.shouldRetreat(creep, fullSquad)) {
            const why = (creep.memory.misc && creep.memory.misc.retreatWhy)
                || (creep.memory.misc && creep.memory.misc.intent === 'pullback' ? 'pullback' : 'shouldRetreat');
            this.noteSquad(creep, 'retreat', why);
        }

        if (forming) {
            this.noteSquad(creep, 'forming', 'waitFor ' + ((creep.memory.misc && creep.memory.misc.waitFor) || 0));
            this.holdForWave(creep);
        }
        if (this.remnantHome(creep)) return;
        this.handleRefillTrip(creep, squad);
        if (this.squadRenewal(creep)) return;
        // borderPatrol() is that op's own move. Do not also run the engine.
        if (this.releaseBorderPatrol(creep, fullSquad)) return;

        if (!creep.memory.initialFormUp && this.isSquadCommitted(creep)) creep.memory.initialFormUp = true;
        if (creep.memory.destination === creep.room.name && !creep.memory.retreating) {
            if (creep.memory.operation === 'stronghold' && creep.strongholdAttack) {
                creep.strongholdAttack({squadMove: true});
            } else if (creep.memory.operation === 'roomDenial' && creep.denyRoom) {
                creep.denyRoom({squadMove: true});
            }
        }
        // Bounded low-tower recovery: denyRoom may have re-picked the
        // spawn/creep behind the blocking rampart. Re-pin the breach
        // rampart so the engine goal and next tick's fire stay on the
        // tile that actually blocks the 2x2 lane.
        const ltMove = this.lowTowerMovement(creep);
        if (ltMove && (ltMove.held || ltMove.mode === 'recover') && !pinnedBreach
            && creep.memory.destination === creep.room.name && this.entryInward(creep.pos)
            && !this.hasOpenFormationGap(creep)) {
            const barrier = this.pickBorderBreachTarget(creep, this.isQuad(creep) ? 2 : 1);
            if (barrier) this.applyBreachTarget(creep, barrier);
        }
        require('squadEngine').run(this);
        this.assertSquadIntent(creep);
    }

    handleFollower() {
        if (this.lowTowerWave(this.creep) && !this.lowTowerReleased(this.creep) && !this.isSquadCommitted(this.creep)) {
            this.lowTowerMusterStep(this.creep);
            return;
        }
        const leader = Game.getObjectById(this.creep.memory.groupLeader);
        if (!leader) {
            if (this.rejoinLowTowerSquad(this.creep)) return;
            if (this.creep.ungroupFromSquad) this.creep.ungroupFromSquad();
            this.handleSolo();
            return;
        }

        if (this.creep.memory.destination !== leader.memory.destination) {
            this.creep.memory.destination = leader.memory.destination;
        }
        if (this.holdInsideTarget(this.creep)) return;
        if (this.steerOffSideEdge(this.creep)) return;
        if (this.catchUpRoute(this.creep, leader)) return;

        // Ensure we're in leader's squad list — only validates once per (leader, follower)
        // pair, so the per-tick includes/push goes away after the first success. Re-runs
        // if we switch leaders (rare) or if the leader's memory was reset.
        if (this.creep.memory.squadListed !== leader.id) {
            const waitFor = this.creep.memory.misc && this.creep.memory.misc.waitFor;
            // bindWaveHere owns membership for uncommitted waitFor waves.
            if (!(waitFor > 1) || this.isSquadCommitted(this.creep)) {
                if (!leader.memory.squadMembers) leader.memory.squadMembers = [];
                if (!leader.memory.squadMembers.includes(this.creep.id)) {
                    leader.memory.squadMembers.push(this.creep.id);
                }
            }
            this.creep.memory.squadListed = leader.id;
        }

        if (this.quadSafeHold(this.creep)) {
            this.creep.memory.target = undefined;
            this.creep.memory.quadWiden = undefined;
            if (leader.memory.squadMoveTick === Game.time || leader.memory.squadKiteTick === Game.time) return;
            return;
        }

        // Squad-wide focus fire: adopt the leader's primary target
        if (leader.memory.target) this.creep.memory.target = leader.memory.target;
        this.creep.memory.quadWiden = leader.memory.quadWiden || undefined;

        // Combat fires first so it isn't lost when kite/move return early.
        // Always run: breach walls may sit on memory.target without being in
        // hostileStructures, and melee needs the adjacent swing.
        this.fireSquadCombat(this.creep);

        const waitFor = this.creep.memory.misc && this.creep.memory.misc.waitFor;
        const forming = waitFor > 1 && !this.isSquadCommitted(this.creep);
        // The leader's squadEngine issues this body's one move.
        if (forming) this.holdForWave(this.creep);
        return;
    }

    handleSolo() {
        const creep = this.creep;
        if (this.lowTowerWave(creep) && !this.lowTowerReleased(creep) && !this.isSquadCommitted(creep)) {
            this.lowTowerMusterStep(creep);
            return;
        }
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const committed = this.isSquadCommitted(creep);

        // Waiting for a squad is not idle: chip a border wall in range, or any
        // hostile in RA range. idleFor skips the whole role (including this).
        if (waitFor > 1 && creep.memory.destination === creep.room.name && this.entryInward(creep.pos)) {
            this.applyBreachTarget(creep, this.pickBorderBreachTarget(creep, 1));
        }
        // Walls used as breach targets are not always in hostileStructures
        // (unowned / not in that filter). Fire off memory.target anyway.
        this.fireSquadCombat(creep);

        if (waitFor > 1 && !committed) {
            if (this.holdForWave(creep)) return;
            // Grouped or committed this tick — gather runs from handleLeader
            // next tick. Walking now is a solo hop out of the bunker.
            if (this.isSquadCommitted(creep) || creep.memory.grouped || creep.memory.leader) return;
        }
        // Committed low-tower straggler: rejoin the wave so the engine
        // owns catch-up. While transit is held, a solo fleeHome here
        // walks it away from dest and competes with the engine step.
        if (committed && this.lowTowerWave(creep)) {
            if (this.rejoinLowTowerSquad(creep)) return;
            const ltMove = this.lowTowerMovement(creep);
            if (ltMove && ltMove.held) return;
        }
        // Committed remnant, no squad: do not hop dest alone.
        if (waitFor > 1 && committed && creep.memory.destination !== creep.room.name) {
            creep.fleeHome(true);
            return;
        }
        if (!creep.handleMilitaryCreep()) creep.fleeHome();
    }

    // Move the leader toward a transit target. Quads use the squad cost matrix
    // and squadMove so the 2×2 stays packed. Duos path solo: squadMove would
    // override the follower's snake-target intent with same-direction formation
    // moves. Solo shibMove sidesteps that — the follower's snake logic handles
    // trailing independently.
    leaderTransit() {
        return false;
    }

    /* ====================== SQUAD HELPERS ====================== */

    // Soft-assignment formup. Each follower independently picks whichever
    // formation slot is closest AND not currently occupied by a squad-mate. If
    // we're already standing on a slot we stay — the rest of the squad fills in
    // around us. This eliminates the swap dance that hard-assigned slots forced
    // when two followers started on each other's "correct" tiles: instead of
    // F1 → F2's slot and F2 → F1's slot (a 2-creep position swap), each just
    // keeps whatever valid slot it's on. New followers arriving fill the
    // remaining gaps.
    // Exception: a follower boxed in by the blob + terrain cannot reach the
    // empty slot. An on-slot mate adjacent to both slides into the empty, and
    // the boxed creep takes the vacated tile.
    getInPosition() {
        return false;
    }

    isCurrentPosViable(creep) {
        if (this.snakesFormation(creep)) return true;
        if (this.squadSplitAcrossRooms(creep)) return true;
        return this.orientationFits(creep, creep.memory.squadOrientation || 0);
    }

    updateOrientation(creep) {
        if (creep.memory.lastOrientationTick === Game.time) return;
        creep.memory.lastOrientationTick = Game.time;

        // Snakes don't use a fixed orientation — trail lastPos / range 1.
        if (this.snakesFormation(creep)) {
            if (creep.memory.squadOrientation) creep.memory.squadOrientation = 0;
            if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
            return;
        }

        const current = creep.memory.squadOrientation || 0;
        const {x, y} = creep.pos;
        const fullSquad = this.squadForWave(creep);
        const packed = this.isFormationPacked(fullSquad, creep);
        const destDir = creep.memory.destination && creep.room.name !== creep.memory.destination
            ? exitDirectionTo(creep.room.name, creep.memory.destination) : 0;
        const destOrients = destDir ? this.destExitOrients(destDir) : [];
        // Packed 2×2 does not re-form. rotatePackedQuad turns it in place
        // (cw / ccw / flip) when a weapon should face the work tile. Dest is
        // the same hop as any other room — do not unpack to change facing.
        if (packed) {
            if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
            return;
        }
        const edge = this.edgeSafeOrientation(x, y);
        const combat = this.combatOrientation(creep, x, y);

        // Unpacked dest-adjacent: form with the leader on the dest-facing corner.
        if (destOrients.length) {
            const destFits = (o) => this.orientationFits(creep, o)
                && (edge === undefined || this.orientationAllowed(edge, o));
            if (destOrients.includes(current) && destFits(current)) {
                if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
                return;
            }
            const fit = destOrients.find(o => destFits(o));
            if (fit !== undefined) {
                if (fit !== current) creep.memory.squadOrientation = fit;
                if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
                return;
            }
        }

        if (edge !== undefined) {
            let next = current;
            if (Array.isArray(edge)) {
                if (!edge.includes(current)) {
                    if (combat !== undefined && edge.includes(combat) && this.orientationFits(creep, combat)) {
                        next = combat;
                    } else {
                        next = edge.find(o => this.orientationFits(creep, o));
                        if (next === undefined) next = edge[0];
                    }
                }
            } else if (current !== edge) {
                next = edge;
            }
            if (next !== current) creep.memory.squadOrientation = next;
            if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
            return;
        }

        if (combat === undefined || !this.orientationFits(creep, combat)) {
            if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
            return;
        }

        if (combat === current) {
            if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
            return;
        }

        const pending = creep.memory.pendingOrientationFlip;
        if (pending && pending.to === combat) {
            if (Game.time - pending.since >= ORIENTATION_HYSTERESIS_TICKS) {
                creep.memory.squadOrientation = combat;
                creep.memory.pendingOrientationFlip = undefined;
            }
        } else {
            creep.memory.pendingOrientationFlip = {to: combat, since: Game.time};
        }
    }

    squadOutput(creep) {
        if (creep._dpsTick === Game.time) return creep._dps || 0;
        let dps = 0;
        const list = this.squadForWave(creep);
        for (let i = 0; i < list.length; i++) {
            const body = list[i] && list[i].body;
            if (!body) continue;
            for (let p = 0; p < body.length; p++) {
                const part = body[p];
                if (!part || !(part.hits > 0)) continue;
                const table = part.boost && typeof BOOSTS !== 'undefined' && BOOSTS[part.type] && BOOSTS[part.type][part.boost];
                if (part.type === WORK) dps += 50 * (table && table.dismantle ? table.dismantle : 1);
                else if (part.type === RANGED_ATTACK) dps += 10 * (table && table.rangedAttack ? table.rangedAttack : 1);
                else if (part.type === ATTACK) dps += 30 * (table && table.attack ? table.attack : 1);
            }
        }
        creep._dps = dps;
        creep._dpsTick = Game.time;
        return dps;
    }

    deltaDir(dx, dy) {
        if (dx === 0 && dy === -1) return TOP;
        if (dx === 1 && dy === -1) return TOP_RIGHT;
        if (dx === 1 && dy === 0) return RIGHT;
        if (dx === 1 && dy === 1) return BOTTOM_RIGHT;
        if (dx === 0 && dy === 1) return BOTTOM;
        if (dx === -1 && dy === 1) return BOTTOM_LEFT;
        if (dx === -1 && dy === 0) return LEFT;
        if (dx === -1 && dy === -1) return TOP_LEFT;
        return 0;
    }

    // true: the square stepped. 'hold': the tough body is already toward the
    // fire, so the weapon turn must not undo it. false: no model, keep the
    // old facing.
    defenderShift(creep, spots, members) {
        try {
            return this.defenderShiftInner(creep, spots, members);
        } catch (e) {
            return false;
        }
    }

    defenderShiftInner(creep, spots, members) {
        const dest = creep.memory && creep.memory.destination;
        const op = creep.memory && creep.memory.operation;
        if (!dest || creep.room.name !== dest) return false;
        if (op !== 'roomDenial' && op !== 'stronghold') return false;
        for (let i = 0; i < spots.length; i++) if (spots[i] && spots[i].fatigue) return false;
        const dm = require('defenderModel');
        const model = dm.forRoom(dest);
        if (!dm.ready(model)) return false;
        const byId = Object.create(null);
        for (let i = 0; i < members.length; i++) if (members[i]) byId[members[i].id] = members[i];
        const bodies = [];
        for (let i = 0; i < spots.length; i++) {
            const spot = spots[i];
            const body = byId[spot.id];
            if (!body) return false;
            let heal = 0;
            let tough = 0;
            const parts = body.body || [];
            for (let p = 0; p < parts.length; p++) {
                if (!parts[p] || !(parts[p].hits > 0)) continue;
                if (parts[p].type === HEAL) heal++;
                else if (parts[p].type === TOUGH) tough += parts[p].hits;
            }
            bodies.push({
                id: spot.id, x: spot.x, y: spot.y,
                hits: body.hits, hitsMax: body.hitsMax, heal: heal, tough: tough,
            });
        }
        const towers = [];
        const live = this.hostileTowersIn(creep.room);
        for (let i = 0; i < live.length; i++) {
            towers.push({x: live[i].pos.x, y: live[i].pos.y, mult: this.towerOperateMultiplier(live[i])});
        }
        const threats = this.adjustedThreats(creep.room);
        const taken = Object.create(null);
        const hostiles = creep.room.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const pos = hostiles[i] && hostiles[i].pos;
            if (pos) taken[pos.x + ',' + pos.y] = 1;
        }
        const open = (x, y) => {
            if (taken[x + ',' + y]) return false;
            return !tileBlocked(new RoomPosition(x, y, dest), true);
        };
        const onTile = this.onWorkTile(creep);
        const slipOk = (!onTile || !this.canTankLiveTowers(creep))
            && creep.memory.squadSlipTick !== Game.time - 1;
        if (slipOk && (towers.length || (threats && threats.length))) {
            const slip = dm.planSideSlip(model, bodies, towers, threats, open);
            if (slip) {
                const dir = this.deltaDir(slip.dx, slip.dy);
                if (dir) {
                    const moves = [];
                    for (let i = 0; i < bodies.length; i++) moves.push({id: bodies[i].id, dir: dir});
                    if (this.issueSquadDirs(creep, members, moves)) {
                        creep.memory.squadSlipTick = Game.time;
                        this.showQuadDebug(creep, 'slip', {x: creep.pos.x + slip.dx, y: creep.pos.y + slip.dy});
                        return true;
                    }
                }
            }
        }
        const face = dm.planFireFace(model, bodies, towers, threats);
        if (!face) return false;
        if (face.kind === 'hold') return 'hold';
        const moves = [];
        for (let i = 0; i < face.moves.length; i++) {
            const step = face.moves[i];
            const dir = this.deltaDir(step.dx, step.dy);
            const body = byId[step.id];
            if (!body || !body.pos) return 'hold';
            const next = dir ? posAfterMove(body.pos, dir) : body.pos;
            if (!next || next.roomName !== dest || tileBlocked(next, true)) return 'hold';
            moves.push({id: step.id, dir: dir});
        }
        if (!this.issueSquadDirs(creep, members, moves)) return 'hold';
        this.showQuadDebug(creep, face.kind, null);
        creep.memory.squadRotateTick = Game.time;
        return true;
    }

    // Weapons (attack / dismantle) rotate onto the side nearest the work
    // tile, or the strongest ranged-mass heading when no tile is planned.
    // Fatigue or a 2×2 on a room edge skips the turn — those steps split
    // the square. Memory._quadFace draws the aim so the facing is visible.
    rotatePackedQuad(creep) {
        if (!creep || !this.isSquadCommitted(creep) || creep.memory.quadSnake) return false;
        if (this.snakesFormation(creep) || !this.isQuad(creep)) return false;
        const members = this.squadForWave(creep);
        if (!this.isFormationPacked(members, creep)) return false;
        const spots = [];
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < members.length; i++) {
            const body = members[i];
            if (!body || !body.pos || body.spawning) return false;
            const weapon = (body.hasActiveBodyparts && (body.hasActiveBodyparts(ATTACK) || body.hasActiveBodyparts(WORK))) ? 1 : 0;
            spots.push({
                id: body.id,
                x: body.pos.x,
                y: body.pos.y,
                roomName: body.pos.roomName,
                fatigue: body.fatigue || 0,
                weapon: weapon,
                leader: body.id === creep.id
            });
            sx += body.pos.x;
            sy += body.pos.y;
        }
        const shifted = this.defenderShift(creep, spots, members);
        if (shifted === true) return true;
        if (shifted === 'hold') return false;
        const aim = this.packedAim(creep, spots, sx / spots.length, sy / spots.length);
        const plan = planPackedRotation(spots, aim);
        if (!plan) {
            if (aim) this.showQuadDebug(creep, 'face', aim);
            return false;
        }
        const byId = Object.create(null);
        for (let i = 0; i < members.length; i++) byId[members[i].id] = members[i];
        for (let i = 0; i < plan.moves.length; i++) {
            const step = plan.moves[i];
            const body = step && byId[step.id];
            if (!body || !step.dir) return false;
            const next = posAfterMove(body.pos, step.dir);
            if (!next || tileBlocked(next, true)) return false;
            if (next.roomName !== body.pos.roomName) return false;
        }
        const moved = this.issueSquadDirs(creep, members, plan.moves);
        if (!moved) return false;
        this.showQuadDebug(creep, plan.kind, aim);
        creep.memory.squadOrientation = plan.orientation;
        creep.memory.squadRotateTick = Game.time;
        if (creep.memory.pendingOrientationFlip) creep.memory.pendingOrientationFlip = undefined;
        clearShibSquadMove(creep);
        return true;
    }

    packedAim(creep, spots, cx, cy) {
        const dest = creep.memory.destination;
        if (dest && creep.room.name === dest && typeof Memory !== 'undefined'
            && Memory.targetRooms && Memory.targetRooms[dest] && Memory.targetRooms[dest].workTile) {
            const tile = Memory.targetRooms[dest].workTile;
            if (tile.x != null && tile.y != null) return {x: tile.x, y: tile.y};
        }
        const hostiles = [];
        const creeps = (creep.room && creep.room.hostileCreeps) || [];
        const structs = (creep.room && creep.room.hostileStructures) || [];
        for (let i = 0; i < creeps.length; i++) {
            if (creeps[i] && creeps[i].pos) hostiles.push({x: creeps[i].pos.x, y: creeps[i].pos.y});
        }
        for (let i = 0; i < structs.length; i++) {
            if (structs[i] && structs[i].pos && structs[i].pos.roomName === creep.room.name) {
                hostiles.push({x: structs[i].pos.x, y: structs[i].pos.y});
            }
        }
        return massAttackAim(cx, cy, spots, hostiles);
    }

    // Unpacked in dest: step back onto last tick's square, else one step
    // toward an inland 2×2. Neither path may leave the destination room.
    recoverUnpackedQuad(creep) {
        const dest = creep.memory && creep.memory.destination;
        if (!dest || !creep.room || creep.room.name !== dest) return false;
        const members = this.squadForWave(creep);
        const spots = [];
        for (let i = 0; i < members.length; i++) {
            const body = members[i];
            if (!body || !body.pos) continue;
            spots.push({
                id: body.id,
                x: body.pos.x,
                y: body.pos.y,
                roomName: body.pos.roomName,
                fatigue: body.fatigue || 0
            });
        }
        // Hold followers even when no step is safe, so a same-tick getInPosition
        // cannot walk the remnant out of dest.
        creep.memory.squadMoveTick = Game.time;
        const anchor = quadAnchors[creep.id];
        if (anchor && anchor.tick < Game.time && Game.time - anchor.tick <= 2) {
            const back = planRevertSteps(spots, anchor.spots, dest);
            if (back && this.issueSquadDirs(creep, members, back)) {
                this.showQuadDebug(creep, 'back', null);
                return true;
            }
        }
        const pad = this.findInlandPad(creep, spots, dest);
        if (!pad) {
            this.showQuadDebug(creep, 'hold', null);
            return false;
        }
        const steps = planPadSteps(spots, pad, dest);
        if (steps && this.issueSquadDirs(creep, members, steps)) {
            this.showQuadDebug(creep, 'pad', {x: pad.x, y: pad.y});
            return true;
        }
        this.showQuadDebug(creep, 'hold', {x: pad.x, y: pad.y});
        return false;
    }

    rememberQuadAnchor(creep, members) {
        if (!creep || !this.isQuad(creep) || !members || !this.isFormationPacked(members, creep)) return;
        const spots = [];
        for (let i = 0; i < members.length; i++) {
            const body = members[i];
            if (!body || !body.pos) return;
            spots.push({id: body.id, x: body.pos.x, y: body.pos.y, roomName: body.pos.roomName});
        }
        if (!quadSquare(spots)) return;
        if (Game.time % 50 === 0) {
            for (const id in quadAnchors) {
                const row = quadAnchors[id];
                if (!row || row.tick + 5 <= Game.time || !Game.getObjectById(id)) delete quadAnchors[id];
            }
            for (const id in inlandPads) {
                const row = inlandPads[id];
                if (!row || row.tick + 8 <= Game.time || !Game.getObjectById(id)) delete inlandPads[id];
            }
        }
        quadAnchors[creep.id] = {tick: Game.time, spots: spots};
    }

    findInlandPad(creep, spots, dest) {
        const cached = inlandPads[creep.id];
        if (cached && cached.room === dest && cached.tick + 8 >= Game.time) return cached.pad;
        let sx = 0;
        let sy = 0;
        let n = 0;
        for (let i = 0; i < spots.length; i++) {
            if (spots[i].roomName !== dest) continue;
            sx += spots[i].x;
            sy += spots[i].y;
            n++;
        }
        const cx = n ? Math.round(sx / n) : creep.pos.x;
        const cy = n ? Math.round(sy / n) : creep.pos.y;
        const terrain = creep.room.getTerrain();
        const open = (x, y) => {
            if (x < 2 || y < 2 || x > 47 || y > 47) return false;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
            return !new RoomPosition(x, y, dest).checkForImpassible(false, true);
        };
        let pad = null;
        for (let r = 0; r <= 8 && !pad; r++) {
            for (let dy = -r; dy <= r && !pad; dy++) {
                for (let dx = -r; dx <= r; dx++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                    const x = cx + dx;
                    const y = cy + dy;
                    if (open(x, y) && open(x + 1, y) && open(x, y + 1) && open(x + 1, y + 1)) {
                        pad = {x: x, y: y};
                        break;
                    }
                }
            }
        }
        inlandPads[creep.id] = {tick: Game.time, room: dest, pad: pad};
        return pad;
    }

    issueSquadDirs(creep, members, moves) {
        if (!moves || !moves.length) return false;
        const byId = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            if (members[i]) byId[members[i].id] = members[i];
        }
        creep.memory.squadMoveTick = Game.time;
        let moved = false;
        for (let i = 0; i < moves.length; i++) {
            const step = moves[i];
            const body = step && byId[step.id];
            if (!body || body.spawning || body.fatigue) continue;
            if (!step.dir) {
                if (body.cancelOrder) body.cancelOrder('move');
                continue;
            }
            const next = posAfterMove(body.pos, step.dir);
            const dest = creep.memory.destination;
            // In dest, drop any step that would cross into another room.
            if (!next || tileBlocked(next, true)
                || (dest && body.pos.roomName === dest && next.roomName !== dest)) {
                if (body.cancelOrder) body.cancelOrder('move');
                continue;
            }
            body._moveIssuer = 'issueSquadDirs';
            body.move(step.dir);
            moved = true;
        }
        return moved;
    }

    // Opt-in. Memory._quadFace = 1 draws the aim and says the turn.
    showQuadDebug(creep, label, aim) {
        if (typeof Memory === 'undefined' || !Memory._quadFace || !creep) return;
        if (creep.say) creep.say(label);
        const visual = creep.room && creep.room.visual;
        if (!visual || !aim || aim.x == null) return;
        visual.line(creep.pos.x, creep.pos.y, aim.x, aim.y, {color: '#ffdd00'});
        visual.text(label, creep.pos.x, creep.pos.y - 0.5, {color: '#ffdd00', font: 0.4});
    }

    // 0 NW / 1 SE / 2 NE / 3 SW. Corners are a single legal value; edges are a pair.
    edgeSafeOrientation(x, y) {
        const n = y <= 5, s = y >= 44, w = x <= 5, e = x >= 44;
        if (n && w) return 0;
        if (s && e) return 1;
        if (n && e) return 2;
        if (s && w) return 3;
        if (n) return [0, 2];
        if (s) return [1, 3];
        if (w) return [0, 3];
        if (e) return [1, 2];
        return undefined;
    }

    orientationAllowed(edge, orient) {
        return edge === orient || (Array.isArray(edge) && edge.includes(orient));
    }

    combatOrientation(creep, x, y) {
        const knownTarget = Game.getObjectById(creep.memory.target);
        let nearestThreat = knownTarget && knownTarget.pos ? knownTarget : null;
        if (!nearestThreat) {
            const candidates = this.room.hostileCreeps.concat(this.room.hostileStructures || []);
            if (candidates.length) nearestThreat = _.min(candidates, t => creep.pos.getRangeTo(t));
        }
        if (!nearestThreat || !nearestThreat.pos || nearestThreat.pos.roomName !== creep.pos.roomName) return undefined;
        const dx = nearestThreat.pos.x - x;
        const dy = nearestThreat.pos.y - y;
        if (dx >= 0 && dy >= 0) return 0;
        if (dx < 0 && dy < 0) return 1;
        if (dx < 0 && dy >= 0) return 2;
        return 3;
    }

    orientationFits(creep, orient) {
        const squadSize = (creep.memory.squadMembers || []).length + 1;
        const offsets = followerOffsets(orient, squadSize);
        if (!offsets.length) return false;
        for (let i = 0; i < offsets.length; i++) {
            const slot = offsetPos(creep.pos, offsets[i].dx, offsets[i].dy);
            if (!slot || tileBlocked(slot, true)) return false;
        }
        return true;
    }

    inHomeColony(creep) {
        const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        return !!(home && creep.room.name === home);
    }

    approachHops(from, to) {
        if (!from || !to) return Infinity;
        if (from === to) return 0;
        try {
            const hops = require('pathRoute').routeDistance(from, to);
            if (hops < Infinity) return hops;
        } catch (e) { /* pathfinder not loaded yet */
        }
        return Game.map.getRoomLinearDistance(from, to);
    }

    nearDestination(leader) {
        if (!leader.memory.destination) return false;
        // Home packs only when a quad's dest shares an exit — otherwise a 2×2
        // pad in the bunker fights the economy. Dest next door IS the staging room.
        if (this.inHomeColony(leader)) {
            return this.isQuad(leader) && !!exitDirectionTo(leader.room.name, leader.memory.destination);
        }
        const dest = leader.memory.destination;
        const staging = leader.memory.misc && leader.memory.misc.stagingRoom;
        if (staging && leader.room.name === staging) return true;
        if (exitDirectionTo(leader.room.name, dest)) return true;
        // Quads pack two route hops out so the last hop is a 2×2. Linear
        // distance packed in SK rooms 2 tiles away that were 6 hops on road.
        const limit = this.isQuad(leader) ? 2 : 1;
        return this.approachHops(leader.room.name, dest) <= limit;
    }

    isQuad(creep) {
        return (creep.memory.squadMembers || []).length + 1 >= 4;
    }

    // 2–3 live: snake. A 3-body remnant cannot pack a 2×2.
    snakesFormation(creep) {
        if (!creep || !creep.memory) return true;
        return ((creep.memory.squadMembers || []).length + 1) < 4;
    }

    isSquadCommitted(creep) {
        return !!(creep.memory.initialFormUp || (creep.memory.misc && creep.memory.misc.sealed));
    }

    // A committed siege whose target op is gone. Recycle next to a spawn,
    // otherwise suicide so the body does not path across the map.
    retireOrphan() {
        const creep = this.creep;
        if (!creep || !creep.memory) return false;
        const mem = creep.memory;
        const op = mem.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return false;
        if (!this.isSquadCommitted(creep)) return false;
        const dest = mem.destination;
        const targets = typeof Memory !== 'undefined' && Memory.targetRooms;
        const destLive = !!(dest && targets && targets[dest]);
        let action = militaryBudget.orphanAction({
            committed: true,
            operation: op,
            destLive: destLive,
            spawnInRoom: false,
        });
        if (action === 'keep') return false;
        this.noteSquad(creep, 'abort', action);
        if (typeof log !== 'undefined' && log.a) {
            log.a(`Orphan ${creep.name} in ${roomLink(creep.room.name)} — ${roomLink(dest)} is gone. Holding to recycle.`, 'OPERATIONS:');
        }
        // The target is gone. Drop it so a cached path cannot walk out the
        // west exit of home into an unplanned room.
        mem.destination = undefined;
        if (mem.misc) mem.misc.stagingRoom = undefined;
        if (action === 'suicide') {
            const spawns = creep.room && creep.room.spawns;
            if (spawns) {
                for (let i = 0; i < spawns.length; i++) {
                    if (spawns[i] && spawns[i].my) {
                        action = 'recycle';
                        break;
                    }
                }
            }
        }
        if (creep.ungroupFromSquad) creep.ungroupFromSquad();
        if (action === 'recycle' && creep.recycleCreep) {
            creep.recycleCreep();
            return true;
        }
        if (creep.suicide) creep.suicide();
        return true;
    }

    squadForWave(creep) {
        if (creep.memory.leader) return this.getSquad().concat(creep);
        const leader = Game.getObjectById(creep.memory.groupLeader);
        if (!leader) return [creep];
        const wave = [leader];
        for (const id of leader.memory.squadMembers || []) {
            const m = Game.getObjectById(id);
            if (m) wave.push(m);
        }
        return wave;
    }

    waveAssembled(creep) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (!(waitFor > 1)) return true;
        return this.sameWaveLiveInRoom(creep).length >= waitFor;
    }

    waveMemberBoostSettled(c) {
        if (!c) return false;
        if (this.lowTowerWave(c)) {
            this.dropLowTowerBoosts(c);
            return true;
        }
        const pending = c.memory.boosts && c.memory.boosts.requestedBoosts;
        if (pending && Object.keys(pending).length) return false;
        if (!this.memberHasPinnedMoveBoost(c)) return false;
        if (c.memory.boostAttempt) return true;
        const op = c.memory && c.memory.operation;
        // Siege: required HEAL/TOUGH (and pinned MOVE) on the body. RA stays
        // opportunistic while a lab is actually ready.
        if (op === 'roomDenial' || op === 'stronghold') return this.memberHasRequiredSiegeBoosts(c);
        if (c.memory.boosts) return false;
        return !!(c.memory.hasBoosted && c.memory.hasBoosted.length);
    }

    waveBoosted(creep, squad) {
        const wave = (squad && creep.memory.leader) ? squad.concat(creep) : this.squadForWave(creep);
        if (!wave.length) return false;
        for (let i = 0; i < wave.length; i++) {
            if (!this.waveMemberBoostSettled(wave[i])) return false;
        }
        return true;
    }

    partCounts(c) {
        const counts = {};
        const body = c && c.body;
        if (!body) return null;
        for (let i = 0; i < body.length; i++) {
            const part = body[i] && (body[i].type || body[i]);
            if (part) counts[part] = (counts[part] || 0) + 1;
        }
        return counts;
    }

    boostedParts(c) {
        const boosted = {};
        const body = c && c.body;
        if (!body) return boosted;
        for (let i = 0; i < body.length; i++) {
            const p = body[i];
            if (p && p.type && p.boost) boosted[p.type] = 1;
        }
        return boosted;
    }

    // Memory only. A mate read on this tick may not carry the prototype
    // methods, and a leftover neededBoosts pin is not "still missing".
    memberHasRequiredSiegeBoosts(c) {
        if (!c || !c.memory) return false;
        if (this.lowTowerWave(c)) {
            this.dropLowTowerBoosts(c);
            return true;
        }
        return require('module.boostClaim').requiredComplete(c.memory, this.partCounts(c), this.boostedParts(c));
    }

    memberHasPinnedMoveBoost(c) {
        if (!c || !c.memory) return false;
        if (c.memory.optionalBoostReleased) return true;
        const nb = c.memory.neededBoosts;
        if (!nb || !nb.moveBoost) return true;
        const gaps = require('module.boostClaim').boostGaps(c.memory, this.partCounts(c), false, this.boostedParts(c));
        return gaps.indexOf(nb.moveBoost) < 0;
    }

    // How long the wave's hasBoosted set has sat unchanged. A lab that never
    // refills used to hold form-up until TTL.
    waveHasOpenBoost(creep) {
        if (this.lowTowerWave(creep)) return false;
        const wave = this.squadForWave(creep);
        const open = require('module.boostClaim').boostStillOpen;
        for (let i = 0; i < wave.length; i++) {
            const member = wave[i];
            if (!member || !member.memory) continue;
            if (open(member.memory)) return true;
            if (!member.memory.hasBoosted && member.memory.neededBoosts) return true;
        }
        return false;
    }

    boostProgressAge(creep) {
        if (!creep.memory.misc) creep.memory.misc = {};
        const wave = this.squadForWave(creep);
        let sig = '';
        for (let i = 0; i < wave.length; i++) {
            const member = wave[i];
            if (!member || !member.memory) continue;
            sig += member.name + ':' + ((member.memory.hasBoosted || []).length) + ';';
        }
        const misc = creep.memory.misc;
        if (misc.boostSig !== sig) {
            misc.boostSig = sig;
            misc.boostSigTick = Game.time;
        }
        return Game.time - (misc.boostSigTick || Game.time);
    }

    waveBoostReport(creep) {
        const wave = this.squadForWave(creep);
        if (this.lowTowerWave(creep)) {
            for (let i = 0; i < wave.length; i++) this.dropLowTowerBoosts(wave[i]);
            return {complete: wave.length > 0, gaps: []};
        }
        const gaps = [];
        for (let i = 0; i < wave.length; i++) {
            const member = wave[i];
            if (!member || !member.memory) continue;
            const missing = require('module.boostClaim').boostGaps(
                member.memory, this.partCounts(member), false, this.boostedParts(member));
            if (missing.length) gaps.push({name: member.name, compounds: missing});
            else require('module.boostClaim').boostComplete(
                member.memory, this.partCounts(member), this.boostedParts(member));
        }
        return {complete: gaps.length === 0 && wave.length > 0, gaps: gaps};
    }

    waveHasPinnedMoveBoost(creep, squad) {
        const wave = (squad && creep.memory.leader) ? squad.concat(creep) : this.squadForWave(creep);
        if (!wave.length) return false;
        for (let i = 0; i < wave.length; i++) {
            if (!this.memberHasPinnedMoveBoost(wave[i])) return false;
        }
        return true;
    }

    isSameWaveMate(creep, c) {
        if (!c || !c.my || !c.memory || c.spawning || c.memory.recycling) return false;
        if ((c.memory.destination || '') !== (creep.memory.destination || '')) return false;
        if ((c.memory.operation || '') !== (creep.memory.operation || '')) return false;
        if (c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed)) return false;
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (((c.memory.misc && c.memory.misc.waitFor) || 0) !== waitFor) return false;
        const loadout = (c.memory.misc && c.memory.misc.loadout) || '';
        const mine = (creep.memory.misc && creep.memory.misc.loadout) || '';
        if (loadout !== mine) return false;
        const role = c.memory.role || '';
        const old = c.memory.oldRole || '';
        return role === 'longbowSquad' || role === 'longbow'
            || old === 'longbowSquad' || old === 'longbow';
    }

    sameWaveLive(creep) {
        const shape = require('siegeSquad');
        let pool = shape.waveCandidates(Game.creeps, Game.time, shape.sharedWaveCache);
        // A body whose role changed this tick is not in the cached list yet.
        let seen = false;
        for (let i = 0; i < pool.length; i++) {
            if (pool[i] && creep && pool[i].name === creep.name) { seen = true; break; }
        }
        if (creep && !seen && shape.isWaveRole(creep)) {
            pool = shape.waveCandidates(Game.creeps, Game.time, shape.sharedWaveCache, {force: true});
        }
        const mates = [];
        for (let i = 0; i < pool.length; i++) {
            if (this.isSameWaveMate(creep, pool[i])) mates.push(pool[i]);
        }
        return mates;
    }

    sameWaveLiveInRoom(creep) {
        const mates = [];
        const creeps = creep.room.myCreeps || [];
        for (let i = 0; i < creeps.length; i++) {
            if (this.isSameWaveMate(creep, creeps[i])) mates.push(creeps[i]);
        }
        return mates;
    }

    // Bind these bodies into one squad. Lowest name leads so every body
    // picks the same winner this tick. Melee puts the first ATTACK body on
    // the front corner — a healer there cannot swing on the breach tile.
    // Membership is capped by the caller.
    forceWaveGroup(mates) {
        if (!mates || mates.length < 2) return false;
        const sorted = mates.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const shape = require('siegeSquad');
        const rows = [];
        for (let i = 0; i < sorted.length; i++) {
            const mate = sorted[i];
            const mem = mate.memory || {};
            rows.push({
                name: mate.name,
                leader: !!mem.leader,
                pending: shape.boostsPending(mem),
                attack: !!(mate.hasActiveBodyparts && mate.hasActiveBodyparts(ATTACK)),
                melee: !!(mem.misc && mem.misc.loadout === 'melee'),
            });
        }
        const leaderName = shape.pickWaveLeader(rows);
        let leader = sorted[0];
        for (let i = 0; i < sorted.length; i++) {
            if (sorted[i].name === leaderName) { leader = sorted[i]; break; }
        }
        if (!leader.memory.oldRole) leader.memory.oldRole = leader.memory.role;
        leader.memory.role = 'longbowSquad';
        leader.memory.leader = true;
        leader.memory.grouped = true;
        leader.memory.squadMembers = [];
        for (let i = 0; i < sorted.length; i++) {
            const c = sorted[i];
            if (c.id === leader.id) continue;
            if (!c.memory.oldRole) c.memory.oldRole = c.memory.role;
            c.memory.role = 'longbowSquad';
            c.memory.grouped = true;
            c.memory.leader = undefined;
            c.memory.squadMembers = undefined;
            c.memory.groupLeader = leader.id;
            c.memory.squadListed = leader.id;
            leader.memory.squadMembers.push(c.id);
        }
        this.squad = null;
        return true;
    }

    waveHasRequiredSiegeBoosts(creep, squad) {
        const wave = (squad && creep.memory.leader) ? squad.concat(creep) : this.squadForWave(creep);
        if (!wave.length) return false;
        for (let i = 0; i < wave.length; i++) {
            if (!this.memberHasRequiredSiegeBoosts(wave[i])) return false;
        }
        return true;
    }

    idleSpawnCount(room) {
        const spawns = (room && room.spawns) || [];
        let n = 0;
        for (let i = 0; i < spawns.length; i++) {
            try {
                if (spawns[i].my && !spawns[i].spawning) n++;
            } catch (e) { /* ignore */
            }
        }
        return n;
    }

    waveRenewCandidates(creep) {
        const wave = this.squadForWave(creep);
        const need = [];
        for (let i = 0; i < wave.length; i++) {
            const c = wave[i];
            if (!c || c.spawning) continue;
            if (c.memory.hasBoosted || c.memory.boostAttempt || c.memory.boosts) continue;
            const ttl = c.ticksToLive || Infinity;
            if (ttl > FORMING_RENEW_TARGET && !c.memory.needsRenewal) continue;
            need.push(c);
        }
        need.sort((a, b) => {
            const dt = (a.ticksToLive || 0) - (b.ticksToLive || 0);
            if (dt) return dt;
            return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });
        return need;
    }

    tryHomeRenew(creep) {
        if (creep.memory.hasBoosted || creep.memory.boostAttempt || creep.memory.boosts) return false;
        // Renewals use the lower military floor. A room that cannot spawn
        // the next wave can still top off a body that is already paid for.
        try {
            if (!require('offensiveGate').militaryRenewAllowed(creep.room)) {
                if (creep.memory.needsRenewal) creep.memory.needsRenewal = undefined;
                return false;
            }
        } catch (e) { /* gate optional */
        }
        // Assembled: boost. Idle spawns after the last pop must not pull the
        // wave onto the apron for a top-off that decays below target again.
        if (this.waveAssembled(creep)) {
            if (creep.memory.needsRenewal) creep.memory.needsRenewal = undefined;
            return false;
        }
        const need = this.waveRenewCandidates(creep);
        if (!need.length || !need.some(c => c.id === creep.id)) {
            if (creep.memory.needsRenewal) creep.memory.needsRenewal = undefined;
            return false;
        }
        const slots = this.idleSpawnCount(creep.room);
        if (!slots) {
            if (creep.memory.needsRenewal) creep.memory.needsRenewal = undefined;
            return false;
        }
        const allowed = need.slice(0, slots);
        if (!allowed.some(c => c.id === creep.id)) {
            if (creep.memory.needsRenewal) creep.memory.needsRenewal = undefined;
            return false;
        }
        return !!(creep.handleRenewing(FORMING_RENEW_TARGET));
    }

    renewWave(creep) {
        return this.tryHomeRenew(creep);
    }

    // Park between the spawn cluster and labs so the wave can renew or boost
    // in a few steps without camping the spawn apron.
    findBoostWaitPos(creep) {
        sweepFormupCaches();
        const room = creep.room;
        const cached = musterCache[room.name];
        if (cached && cached.tick + MUSTER_CACHE_TTL > Game.time) {
            const pos = new RoomPosition(cached.x, cached.y, room.name);
            if (!pos.checkForImpassible(false, true)) return pos;
        }

        const spawns = [];
        const roomSpawns = room.spawns || [];
        for (let i = 0; i < roomSpawns.length; i++) {
            try {
                if (roomSpawns[i].my) spawns.push(roomSpawns[i]);
            } catch (e) { /* ignore */ }
        }
        const labs = room.labs || [];

        const avg = (list) => {
            let x = 0;
            let y = 0;
            for (let i = 0; i < list.length; i++) {
                x += list[i].pos.x;
                y += list[i].pos.y;
            }
            return {x: x / list.length, y: y / list.length};
        };

        let spawnC;
        if (spawns.length) spawnC = avg(spawns);
        else if (room.storage) spawnC = {x: room.storage.pos.x, y: room.storage.pos.y};
        else spawnC = {x: 25, y: 25};

        let labC;
        if (labs.length) labC = avg(labs);
        else if (room.memory.labHub && room.memory.labHub.x !== undefined) {
            labC = {x: room.memory.labHub.x, y: room.memory.labHub.y};
        } else if (room.controller) {
            labC = {x: room.controller.pos.x, y: room.controller.pos.y};
        } else {
            labC = {x: 25, y: 25};
        }
        if (labC.x === spawnC.x && labC.y === spawnC.y) {
            labC = {x: spawnC.x, y: spawnC.y + 4};
        }

        // Slightly lab-biased midpoint so the search starts off the apron.
        const tx = spawnC.x + (labC.x - spawnC.x) * 0.55;
        const ty = spawnC.y + (labC.y - spawnC.y) * 0.55;
        const ix = Math.round(tx);
        const iy = Math.round(ty);

        const terrain = room.getTerrain();
        const cheby = (ax, ay, bx, by) => Math.max(Math.abs(ax - bx), Math.abs(ay - by));
        const spawnRange = (x, y) => {
            let min = Infinity;
            for (let i = 0; i < spawns.length; i++) {
                const d = cheby(x, y, spawns[i].pos.x, spawns[i].pos.y);
                if (d < min) min = d;
            }
            return min;
        };
        const labRange = (x, y) => {
            if (!labs.length) return cheby(x, y, labC.x, labC.y);
            let min = Infinity;
            for (let i = 0; i < labs.length; i++) {
                const d = cheby(x, y, labs[i].pos.x, labs[i].pos.y);
                if (d < min) min = d;
            }
            return min;
        };
        const walkable = (x, y) => {
            if (x < 2 || x > 47 || y < 2 || y > 47) return false;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
            return !new RoomPosition(x, y, room.name).checkForImpassible(false, true);
        };

        let best = null;
        let bestScore = Infinity;
        for (let r = 0; r <= 10; r++) {
            for (let dx = -r; dx <= r; dx++) {
                for (let dy = -r; dy <= r; dy++) {
                    if (r && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                    const x = ix + dx;
                    const y = iy + dy;
                    if (!walkable(x, y)) continue;
                    const sr = spawns.length ? spawnRange(x, y) : 99;
                    if (sr < MUSTER_MIN_SPAWN_RANGE) continue;
                    const lr = labRange(x, y);
                    let score = cheby(x, y, tx, ty);
                    if (lr > 5) score += (lr - 5) * 3;
                    if (score < bestScore) {
                        bestScore = score;
                        best = new RoomPosition(x, y, room.name);
                    }
                }
            }
            if (best && bestScore < 8) break;
        }

        if (!best) {
            const dx = Math.sign(Math.round(labC.x - spawnC.x)) || 0;
            const dy = Math.sign(Math.round(labC.y - spawnC.y)) || 1;
            for (let dist = MUSTER_MIN_SPAWN_RANGE; dist <= 6 && !best; dist++) {
                const x = Math.round(spawnC.x + dx * dist);
                const y = Math.round(spawnC.y + dy * dist);
                if (walkable(x, y) && (!spawns.length || spawnRange(x, y) >= MUSTER_MIN_SPAWN_RANGE)) {
                    best = new RoomPosition(x, y, room.name);
                }
            }
        }

        if (best) musterCache[room.name] = {x: best.x, y: best.y, tick: Game.time};
        return best;
    }

    onSpawnApron(creep) {
        const spawns = creep.room.spawns || [];
        for (let i = 0; i < spawns.length; i++) {
            try {
                if (spawns[i].my && creep.pos.getRangeTo(spawns[i]) <= 1) return true;
            } catch (e) { /* ignore */ }
        }
        return false;
    }

    // Travel already decides this. A duo is the snake: every weapon adjacent
    // to a healer. A quad is any inland 2×2, the same square quadSquare
    // accepts at a room exit. The cached anchor is only a place to walk
    // toward, and it is dropped when the member list changes.
    waveShapeMembers(creep) {
        const wave = this.squadForWave(creep);
        const members = [];
        for (let i = 0; i < wave.length; i++) {
            const c = wave[i];
            if (!c || !c.pos || c.spawning) continue;
            let weapon = false;
            let healer = false;
            const body = c.body || [];
            for (let p = 0; p < body.length; p++) {
                const type = body[p] && (body[p].type || body[p]);
                if (type === HEAL) healer = true;
                if (type === ATTACK || type === WORK) weapon = true;
            }
            members.push({
                name: c.name,
                id: c.id,
                x: c.pos.x,
                y: c.pos.y,
                weapon: weapon && !healer,
                healer: healer,
                spawning: false,
            });
        }
        return members;
    }

    formationReady(creep) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const members = this.waveShapeMembers(creep);
        if (waitFor > 1 && members.length < waitFor) return false;
        return require('siegeSquad').shapeReady(members);
    }

    // Duos close on their partner, the same range-1 follow the exit code
    // uses. Quads call getInPosition, the packed 2×2 filler. A partial
    // slot map is never stored.
    walkToShape() {
        return false;
    }

    goToMusterPad(creep) {
        const pad = this.findBoostWaitPos(creep);
        if (!pad) return false;
        // Low-tower waves walk straight to the muster tile, one move per tick.
        if (this.lowTowerWave(creep)) {
            this.dropLowTowerBoosts(creep);
            const range = creep.memory.leader ? 0 : 1;
            if (creep.pos.getRangeTo(pad) > range) {
                creep._lowTowerMusterTick = Game.time;
                creep._moveIssuer = 'lowtower-muster';
                creep.shibMove(pad, {range: range, forceSolo: true});
            }
            return true;
        }
        // Leader sits on the pad; everyone else fills the ring. Range 1 of a
        // range-3 pad can still be range 2 of a spawn, which is off the apron.
        const range = creep.memory.leader ? 0 : 1;
        if (!this.onSpawnApron(creep) && creep.pos.getRangeTo(pad) <= range) return true;
        return true;
    }

    commitSquad(creep, squad) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || ((squad && squad.length) + 1) || 1;
        const members = (squad && creep.memory.leader) ? squad.concat(creep) : this.squadForWave(creep);
        for (let i = 0; i < members.length; i++) {
            const c = members[i];
            if (!c) continue;
            if (c.clearBoostLabs) c.clearBoostLabs();
            if (c.clearShibMove) c.clearShibMove();
            if (!c.memory.misc) c.memory.misc = {};
            c.memory.misc.sealed = true;
            c.memory.misc.committedSize = waitFor;
            c.memory.misc.boostWaitTick = undefined;
            c.memory.initialFormUp = true;
            if (c.memory._shibMove !== undefined) delete c.memory._shibMove;
            if (c.memory.idle !== undefined) delete c.memory.idle;
            if (c.memory.idleSet !== undefined) delete c.memory.idleSet;
            try { c.idle = 0; } catch (e) { /* idle setter is optional in harnesses */ }
        }
        const dest = creep.memory && creep.memory.destination;
        const live = dest && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
        if (live && !live.launchTick) live.launchTick = Game.time;
        // Snapshot low-tower cover at commit, the verdict that let this
        // wave out. It does not freeze later reads: only the two-strike
        // sweep in siegeLowTower can confirm a sustained cover failure
        // and escalate to abort, and transit suppression in this role /
        // squadEngine keeps a transient re-read from flipping phases.
        if (live && dest && this.lowTowerWave(creep)) {
            try {
                const lt = require('siegeLowTower');
                if (typeof lt.noteWaveLaunched === 'function') lt.noteWaveLaunched(live, Game.time);
                if (typeof lt.latchCover === 'function') {
                    lt.latchCover(live, typeof INTEL !== 'undefined' ? INTEL[dest] : null, dest);
                }
            } catch (e) { /* first committed sweep latches instead */ }
        }
        this.noteSiegeFormed(creep, members);
        this.noteSquad(creep, 'committed', 'seal');
    }

    markFormingLive(creep, live) {
        if (!creep.memory.misc) creep.memory.misc = {};
        const misc = creep.memory.misc;
        if (misc.formLive !== live) {
            misc.formLive = live;
            misc.formLiveTick = Game.time;
        } else if (!misc.formLiveTick) {
            misc.formLiveTick = Game.time;
        }
    }

    formingGiveUp(creep) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (!(waitFor > 1) || this.isSquadCommitted(creep)) return false;
        const live = this.sameWaveLiveInRoom(creep).length;
        if (live >= waitFor) return false;
        // Eggs and walkers must finish. A queue entry that cannot spawn must
        // not hold the pad until TTL expires.
        if ((creep.ticksToLive || Infinity) < FORMING_ABANDON_TTL) {
            const liveIncoming = !!(creep.waveStillIncoming && creep.waveStillIncoming(true));
            return !liveIncoming;
        }
        if (creep.waveStillIncoming && creep.waveStillIncoming()) return false;
        this.markFormingLive(creep, live);
        const since = (creep.memory.misc && creep.memory.misc.formLiveTick) || Game.time;
        return Game.time - since >= FORMING_STALL_TICKS;
    }

    waveBoostStalled(creep) {
        if (this.lowTowerWave(creep)) return false;
        if (!this.waveAssembled(creep) || this.isSquadCommitted(creep)) return false;
        if (!creep.memory.misc) creep.memory.misc = {};
        if (!creep.memory.misc.boostWaitTick) creep.memory.misc.boostWaitTick = Game.time;
        return Game.time - creep.memory.misc.boostWaitTick >= BOOST_WAIT_TICKS;
    }

    // Keep waiting while the dose is already in the room. One extension,
    // then the same 300-tick bound. Unavailable mineral still recycles.
    holdBoostStall(creep) {
        if (!this.waveBoostStalled(creep)) {
            if (!creep.memory.boosts && !creep.memory.boostAttempt && !creep.memory.hasBoosted
                && !this.pendingBoostWalk(creep)) {
                this.goToMusterPad(creep);
            }
            return true;
        }
        const misc = creep.memory.misc || (creep.memory.misc = {});
        const action = require('module.boostClaim').stallAction({
            stalled: true,
            mineralInRoom: this.missingBoostInRoom(creep),
            extended: !!misc.boostWaitExtended,
            age: Game.time - (misc.boostWaitExtended || 0),
            bound: BOOST_WAIT_TICKS,
        });
        if (action === 'extend') {
            misc.boostWaitExtended = Game.time;
            misc.boostWaitTick = Game.time;
            return true;
        }
        return action === 'wait';
    }

    missingRequiredResources(member) {
        const out = [];
        const nb = member && member.memory && member.memory.neededBoosts;
        if (!nb) return out;
        const has = member.memory.hasBoosted || [];
        if (nb.boost && has.indexOf(nb.boost) < 0) out.push(nb.boost);
        if (nb.toughBoost && has.indexOf(nb.toughBoost) < 0) out.push(nb.toughBoost);
        if (nb.moveBoost && member.hasPinnedMoveBoost && !member.hasPinnedMoveBoost()) out.push(nb.moveBoost);
        return out;
    }

    roomHoldsBoost(room, resource) {
        if (!room || !resource) return false;
        const piles = [room.storage, room.terminal, room.factory];
        for (let i = 0; i < piles.length; i++) {
            const pile = piles[i];
            if (pile && pile.store && pile.store[resource] > 0) return true;
        }
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (lab && lab.store && lab.store[resource] > 0) return true;
        }
        return false;
    }

    // True when every missing required boost is already in this room.
    missingBoostInRoom(creep) {
        const wave = this.squadForWave(creep);
        let missing = false;
        for (let i = 0; i < wave.length; i++) {
            const member = wave[i];
            if (!member) continue;
            const resources = this.missingRequiredResources(member);
            for (let r = 0; r < resources.length; r++) {
                missing = true;
                if (!this.roomHoldsBoost(creep.room, resources[r])) return false;
            }
        }
        return missing;
    }

    vacateBoostPad(creep) {
        if (!creep || !creep.memory || !creep.pos || !creep.room) return false;
        const shape = siegeShape();
        // Committed squads do not walk back to the pad at all.
        if (shape.squadCommitted(creep.memory)) return false;
        if (this.lowTowerWave(creep)) {
            this.dropLowTowerBoosts(creep);
            return false;
        }
        // Still owed a boost: this body's lab walk owns the tile.
        if (shape.boostsPending(creep.memory)) return false;
        // boostsPending is false once every mapped compound is in
        // hasBoosted, even while boosts.labs remains. Drop that leftover
        // claim here so skipping tryToBoost cannot keep it for 21 ticks.
        if (creep.closeFinishedBoostClaim) creep.closeFinishedBoostClaim();
        // The wait ring is Chebyshev 2. A finished body on it still walls
        // in a mate that has to reach a stand (dojo SB-24 r15/r16:
        // 34,29 / 35,28 / 36,28 for 300+ ticks).
        const padRange = shape.boostParkRange(false);
        const labs = creep.room.labs || [];
        let padLab = null;
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || !lab.pos || creep.pos.getRangeTo(lab) > padRange) continue;
            padLab = lab;
            break;
        }
        if (!padLab) return false;
        const wave = this.sameWaveLive(creep);
        const mems = [];
        for (let i = 0; i < wave.length; i++) if (wave[i] && wave[i].memory) mems.push(wave[i].memory);
        // Leave while a mate still has a claim, or while the rest of the
        // waitFor wave has not spawned yet. Waiting for a live claim left
        // the first body on the ring until body #2 popped.
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const incoming = waitFor > 1 && wave.length < waitFor;
        if (!shape.waveBoostOpen(mems) && !incoming) return false;
        if (creep.leaveBoostPad) creep.leaveBoostPad(padLab);
        else {
            creep._padBlocked = padLab.id;
            this.raiseDojo(creep, 'blocked-pad', {kind: 'blocked-pad', lab: padLab.id}, creep.name);
        }
        return true;
    }

    // Room-mates are the wave. Bind up to waitFor; recycle extras. Never shrink
    // waitFor — a 3-body close-out is a recycle, not a success.
    bindWaveHere(creep) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const mates = this.sameWaveLiveInRoom(creep);
        if (mates.length < 2) return mates;
        const cap = waitFor > 1 ? waitFor : mates.length;
        const sorted = mates.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const keep = sorted.slice(0, cap);
        const extras = sorted.slice(keep.length);
        this.forceWaveGroup(keep);
        for (let i = 0; i < extras.length; i++) {
            const extra = extras[i];
            if (!extra) continue;
            if (!idleMilitary.park(extra)) {
                if (extra.ungroupFromSquad) extra.ungroupFromSquad();
                if (extra.recycleCreep) extra.recycleCreep();
            }
        }
        return keep;
    }

    destOpLive(dest) {
        return !!(dest && (Memory.targetRooms[dest] || Memory.auxiliaryTargets[dest]));
    }

    destSiegeLive(dest) {
        const op = dest && (Memory.targetRooms[dest] || Memory.auxiliaryTargets[dest]);
        return !!(op && (op.type === 'roomDenial' || op.type === 'stronghold'));
    }

    cancelledDestAtHome(creep) {
        const dest = creep.memory.destination;
        if (!dest || ['borderPatrol', 'guard', 'harass', 'rebuild'].includes(creep.memory.operation)) return false;
        const siegeOp = creep.memory.operation === 'roomDenial' || creep.memory.operation === 'stronghold';
        const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        if (siegeOp ? this.destSiegeLive(dest) : (this.destOpLive(dest) || spawnState.contestDestLive(home, dest))) return false;
        return !!(home && creep.room.name === home);
    }

    // Contest waves only. Siege recycle stays on its own path.
    noteContestRecycle(creep) {
        if (!creep || !creep.memory || creep.memory.operation !== 'contestRemote') return;
        const colony = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        spawnState.noteContestRecycle(colony, creep.memory.destination);
    }

    offerReuse(creep) {
        if (!creep) return false;
        if (idleMilitary.park(creep)) return true;
        if (creep.recycleCreep) {
            this.noteContestRecycle(creep);
            creep.recycleCreep();
        }
        return false;
    }

    // Park what we can. A body that does not fit the pool still recycles.
    offerReuseWave(creep) {
        const wave = this.sameWaveLive(creep);
        const list = wave && wave.length ? wave : [creep];
        const seen = {};
        let parked = false;
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            if (!c || seen[c.name]) continue;
            seen[c.name] = true;
            if (idleMilitary.park(c)) parked = true;
            else if (c.recycleCreep) c.recycleCreep();
        }
        return parked;
    }

    recycleWave(creep) {
        this.noteContestRecycle(creep);
        this.offerReuseWave(creep);
    }

    // destWas: the caller may already have parked this body (park clears the
    // destination), so the log must not read it back from memory.
    recycleForming(creep, gaps, destWas) {
        const dest = destWas || (creep.memory && creep.memory.destination);
        const list = gaps || [];
        let detail = list.length ? '' : 'form aborted';
        if (list.length) {
            const bits = [];
            for (let i = 0; i < list.length; i++) {
                const row = list[i];
                bits.push((row.name || '?') + ' missing ' + (row.compounds || []).join('+'));
            }
            detail = bits.join(', ');
        }
        // One line per abort. A body that could not leave the form used to
        // log this every tick until it died.
        const misc = creep.memory && (creep.memory.misc || (creep.memory.misc = {}));
        if (typeof log !== 'undefined' && log.a && (!misc || !misc.formAbortLog || Game.time - misc.formAbortLog >= FORM_ABORT_LOG_TICKS)) {
            if (misc) misc.formAbortLog = Game.time;
            const where = dest ? roomLink(dest) : ((creep.room && creep.room.name) || 'unknown');
            log.a(`Recycling forming wave in ${where} — ${detail}.`, 'OPERATIONS:');
        }
        const wave = this.sameWaveLive(creep);
        const members = wave && wave.length ? wave : [creep];
        const stuck = Object.create(null);
        for (let i = 0; i < list.length; i++) if (list[i].name) stuck[list[i].name] = 1;
        const everyone = !list.length;
        for (let i = 0; i < members.length; i++) {
            const c = members[i];
            if (!c || (!everyone && !stuck[c.name])) continue;
            this.dropWaveWait(c, true);
        }
    }

    // Park clears waitFor. A body that cannot park used to keep it, so the
    // next spawn saw healers at 0 and weapons at 4.
    // dissolve: the wave itself is being given up (it can never reach waitFor
    // or never got its boosts), so a fully boosted body is not a "stale claim to
    // keep" any more. It parks (boosts kept) or recycles. Without this a lone
    // boosted body skipped both and re-logged the abort every tick until TTL.
    dropWaveWait(creep, dissolve) {
        if (!creep) return;
        // The leader's tick must not move a mate. The mate recycles on its own tick.
        if (creep !== this.creep) {
            if (creep.memory) {
                creep.memory.recycleAsk = Game.time;
                creep.memory.recycleDissolve = dissolve ? 1 : undefined;
            }
            return;
        }
        const dissolveNow = !!dissolve || !!(creep.memory && creep.memory.recycleDissolve);
        if (creep.memory) {
            creep.memory.recycleAsk = undefined;
            creep.memory.recycleDissolve = undefined;
        }
        const claim = require('module.boostClaim');
        const counts = {};
        const boosted = {};
        const body = creep.body;
        if (body) {
            for (let i = 0; i < body.length; i++) {
                const p = body[i];
                if (!p) continue;
                const type = p.type || p;
                if (type) counts[type] = (counts[type] || 0) + 1;
                if (p.boost) boosted[type] = 1;
            }
        }
        // Leftover boosts.labs after the body is done is a stale claim, not
        // a recycle. r12 recycled boosted military ~400 ticks after boosting.
        if (claim.skipBoostRecycle(creep.memory, counts, boosted)) {
            if (creep.clearBoostLabs) creep.clearBoostLabs();
            if (!dissolveNow) return;
        }
        if (idleMilitary.park(creep)) return;
        const mem = creep.memory;
        if (mem && mem.misc) {
            const loadout = mem.misc.loadout;
            mem.misc = loadout ? {loadout: loadout} : {};
        }
        if (creep.recycleCreep) {
            this.noteBoostLoss(creep);
            creep.recycleCreep();
        }
    }

    // The siege is gone. An incomplete wave must not park and renew.
    recycleLone(creep) {
        this.noteContestRecycle(creep);
        const wave = this.sameWaveLive(creep);
        const list = (wave && wave.length) ? wave : [creep];
        const seen = Object.create(null);
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            if (!c || seen[c.name]) continue;
            seen[c.name] = 1;
            if (c.ungroupFromSquad) c.ungroupFromSquad();
            if (c.recycleCreep) c.recycleCreep();
        }
    }

    // Spawn N, bind them at formColony, boost, leave together.
    // Incomplete waves park (boosts kept) or recycle. They never shrink waitFor.
    holdForWave(creep) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (!(waitFor > 1) || this.isSquadCommitted(creep)) return false;
        if (this.cancelledDestAtHome(creep)) {
            this.recycleLone(creep);
            return true;
        }

        const colony = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        const assembled = this.waveAssembled(creep);
        const abort = this.formingGiveUp(creep);

        if (colony && creep.room.name !== colony) {
            if (abort) {
                if (this.creepBoostOpen(creep)) return true;
                this.recycleForming(creep);
                return true;
            }
            return true;
        }

        this.bindWaveHere(creep);

        if (abort) {
            if (this.creepBoostOpen(creep)) return true;
            this.recycleForming(creep);
            return true;
        }

        if (!assembled) {
            if (creep.memory.misc && creep.memory.misc.boostWaitTick) {
                creep.memory.misc.boostWaitTick = undefined;
            }
            if (!this.pendingBoostWalk(creep) && this.renewWave(creep)) return true;
            if (!creep.memory.boosts && !creep.memory.hasBoosted && !this.pendingBoostWalk(creep)) {
                this.goToMusterPad(creep);
            }
            return true;
        }

        return this.finishFormingWave(creep);
    }

    finishFormingWave(creep) {
        const mates = this.sameWaveLiveInRoom(creep);
        if (mates.length < 2) {
            this.offerReuse(creep);
            return true;
        }
        // Followers do not commit. Once boosted they still walk to their slot.
        if (!creep.memory.leader) {
            if (this.memberHasRequiredSiegeBoosts(creep)) this.walkToShape(creep);
            return true;
        }

        const paired = !this.needsAdjacentHealer(creep) || this.formationReady(creep);
        const report = this.waveBoostReport(creep);
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || mates.length;
        const ttlFailed = (creep.ticksToLive || Infinity) < FORMING_ABANDON_TTL;
        const decision = require('module.boostClaim').formCommit({
            complete: report.complete,
            live: mates.length,
            waitFor: waitFor,
            paired: paired,
            ttlFailed: false,
        });

        if (decision === 'commit') {
            if (this.firstWaveTierBlocked(creep)) {
                if (ttlFailed || this.waveBoostStalled(creep)) {
                    this.recycleWave(creep);
                    return true;
                }
                creep._siegeIdle = 'tierGate';
                return true;
            }
            // Not formed yet. Do not leave the colony into a dump the wave
            // cannot heal. Stay put (or walk home) until the room cools.
            // Low-tower waves take this decision from the live cover verdict
            // (latchedCover re-reads intel; the commit snapshot does not
            // freeze it). Pre-commit a transient spike only delays commit;
            // post-commit transit suppression prevents mid-crossing flips.
            const ltOp = typeof Memory !== 'undefined' && Memory.targetRooms
                ? Memory.targetRooms[creep.memory.destination] : null;
            const dumpHold = this.lowTowerWave(creep)
                ? require('siegeLowTower').latchedCover(ltOp, creep.memory.destination) === false
                : this.incomingExceedsSurvival(creep, this.squadForWave(creep));
            if (dumpHold) {
                if (ttlFailed || this.waveBoostStalled(creep)) {
                    this.recycleWave(creep);
                    return true;
                }
                const colony = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
                if (colony && creep.room.name !== colony) this.retreatSquad(creep);
                return true;
            }
            this.commitSquad(creep);
            return false;
        }
        if (report.complete) {
            if (!creep.memory.misc) creep.memory.misc = {};
            if (this.formationReady(creep)) {
                this.commitSquad(creep);
                return false;
            }
            if (!creep.memory.misc.formSince) creep.memory.misc.formSince = Game.time;
            const age = Game.time - creep.memory.misc.formSince;
            // One clock. The 150-tick abort recycled a boosted quad that was
            // one tile off a square and then spawned replacements.
            if (age >= BOOST_WAIT_TICKS) {
                const members = this.waveShapeMembers(creep);
                const where = [];
                for (let i = 0; i < members.length; i++) {
                    where.push(members[i].name + ' ' + members[i].x + ',' + members[i].y);
                }
                const dest = creep.memory.destination;
                if (typeof log !== 'undefined' && log.a) {
                    log.a(`Aborting form-up in ${roomLink(dest)} — not in shape after ${age} ticks. ${where.join('; ')}.`, 'OPERATIONS:');
                }
                this.recycleForming(creep);
                return true;
            }
            this.walkToShape(creep);
            return true;
        }
        if (!report.complete && (this.boostProgressAge(creep) >= BOOST_WAIT_TICKS || ttlFailed
            || this.creepBoostOpen(creep) || this.waveHasOpenBoost(creep))) {
            const age = this.boostProgressAge(creep);
            if (!ttlFailed && age < BOOST_WAIT_TICKS) return true;
            const destWas = creep.memory.destination;
            const ready = [];
            const wave = this.squadForWave(creep);
            for (let i = 0; i < wave.length; i++) {
                const member = wave[i];
                if (!member) continue;
                if (this.memberHasRequiredSiegeBoosts(member)) ready.push(member);
                else this.dropWaveWait(member);
            }
            if (ready.length >= 2) {
                for (let i = 0; i < ready.length; i++) {
                    const mem = ready[i].memory;
                    if (!mem.misc) mem.misc = {};
                    mem.misc.waitFor = ready.length;
                    mem.misc.boostWaitTick = undefined;
                }
                if (typeof log !== 'undefined' && log.a) {
                    log.a(`Launching ${ready.length} in ${roomLink(creep.memory.destination)} — boost wait expired for the rest.`, 'OPERATIONS:');
                }
                if (this.formationReady(creep)) {
                    this.commitSquad(creep);
                    return false;
                }
                this.walkToShape(creep);
                return true;
            }
            this.recycleForming(creep, report.gaps, destWas);
            return true;
        }
        if (ttlFailed || !this.holdBoostStall(creep)) {
            this.recycleForming(creep, report.gaps);
            return true;
        }
        if (!creep.memory.boosts && !creep.memory.boostAttempt && !creep.memory.hasBoosted
            && !this.pendingBoostWalk(creep)) {
            this.goToMusterPad(creep);
        }
        return true;
    }

    recordSquadSiegeDeparture(creep) {
        if (!creep || creep.memory.siegeWaveRecorded) return;
        const op = creep.memory.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return;
        const waitFor = creep.memory.misc && creep.memory.misc.waitFor;
        if (!(waitFor > 1) || !this.isSquadCommitted(creep)) return;
        const dest = creep.memory.destination;
        if (!dest || creep.room.name !== dest) return;
        const wave = this.squadForWave(creep);
        for (let i = 0; i < wave.length; i++) {
            if (wave[i]) wave[i].memory.siegeWaveRecorded = true;
        }
        creep.memory.siegeWaveRecorded = true;
        require('hcTargets').recordSiegeWave(dest);
        try {
            const bodies = [];
            for (let i = 0; i < wave.length; i++) {
                if (wave[i] && wave[i].body) bodies.push(wave[i].body);
            }
            if (creep.body) bodies.push(creep.body);
            siegeLog.noteArrival(dest, op, creep.ticksToLive || 0, siegeLog.boostCode(bodies));
        } catch (e) { /* recorder must not change the fight */ }
    }

    // Formed quad that bled to 2–3. WaitFor 4 would park them for a 2×2 that
    // cannot exist; they snake and shoot instead.
    canFightAsDuo(creep) {
        const live = (creep.memory.squadMembers || []).length + 1;
        if (live < 2 || live >= 4) return false;
        if (creep.memory.initialFormUp) return true;
        return !!(creep.memory.destination && creep.memory.destination === creep.room.name);
    }

    destHasLongbowPartner(creep) {
        const dest = creep.memory.destination;
        if (!dest || creep.room.name !== dest) return false;
        const sealed = !!(creep.memory.misc && creep.memory.misc.sealed);
        return this.room.myCreeps.some(c => {
            if (c.id === creep.id || c.spawning) return false;
            if (c.memory.destination !== dest) return false;
            if (!!(c.memory.misc && c.memory.misc.sealed) !== sealed) return false;
            const role = c.memory.role || '';
            const old = c.memory.oldRole || '';
            return role === 'longbowSquad' || role === 'longbow'
                || old === 'longbowSquad' || old === 'longbow';
        });
    }

    // Duos snake; they do not need a packed 2×2 before the leader will move.
    squadReadyToFight(creep, squad) {
        const inDest = !!(creep.memory.destination && creep.memory.destination === creep.room.name);
        if (inDest && !this.isQuad(creep)) {
            if ((squad && squad.length >= 1) || this.destHasLongbowPartner(creep)) return true;
            return false;
        }
        // Exit, 1 walkable, then walls: a 2×2 cannot pack on that strip, so
        // "wait for formation" never ends. Breach first, pack after the gap.
        // Quads still need the rest of the blob on the exit (or straddling it);
        // otherwise a solo leader on the dest strip walks in with 1-2 followers.
        if (inDest && this.entryInward(creep.pos)) {
            if (this.isQuad(creep)) {
                if (this.isFormationPacked((squad || this.getSquad()).concat(creep), creep)) return true;
            } else if ((squad && squad.length >= 1) || this.destHasLongbowPartner(creep)) {
                return true;
            }
        }
        if (!this.hasFullSquad(creep)) return false;
        if (!this.isQuad(creep)) return true;
        return this.isFormationPacked((squad || this.getSquad()).concat(creep), creep);
    }

    // A formed quad that bled to a pair still has waitFor 4, so refill/assemble
    // treat it as incomplete and park or walk home. Drop to duo, then seal so
    // replacements spawn and form a new quad instead of joining this pair
    // (the remnant usually times out before that quad arrives).
    adoptDuoIfQuadRemnant(creep) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (waitFor <= 2) return false;
        if (!this.canFightAsDuo(creep)) return false;
        // Overmatched or split: remnantHome owns the wave. Dropping waitFor
        // to 2 while a mate is already walking home leaves the leftover
        // idle (lowtower-1-def waitFor:2 + shibMove home).
        const members = this.squadForWave(creep);
        if (this.incomingExceedsSurvival(creep, members, 0)) return false;
        const here = creep.room && creep.room.name;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m) continue;
            const r = (m.pos && m.pos.roomName) || (m.room && m.room.name);
            if (r && here && r !== here) return false;
        }

        if (creep.clearBoostLabs) creep.clearBoostLabs();
        if (!creep.memory.misc) creep.memory.misc = {};
        creep.memory.misc.waitFor = 2;
        creep.memory.misc.sealed = true;
        creep.memory.quadWiden = undefined;
        creep.memory.quadPathBlocked = undefined;
        creep.memory.quadSnake = undefined;
        creep.memory.quadSnakeDir = undefined;
        clearShibSquadMove(creep);
        const follower = Game.getObjectById(creep.memory.squadMembers[0]);
        if (follower) {
            if (follower.clearBoostLabs) follower.clearBoostLabs();
            if (!follower.memory.misc) follower.memory.misc = {};
            follower.memory.misc.waitFor = 2;
            follower.memory.misc.sealed = true;
            follower.memory.quadWiden = undefined;
            clearShibSquadMove(follower);
        }
        return true;
    }

    // Fallback assemble point when the current tile cannot host the 2×2.
    // Dest or a threatened room: sit on the entry exit. Callers skip this
    // when isCurrentPosViable is already true.
    holdAtExit(creep, squad) {
        const inDest = !!(creep.memory.destination && creep.room.name === creep.memory.destination);
        const threatened = !!(this.room.hostileCreeps.length || this.room.hostileStructures.length);
        if (!inDest && !threatened) return false;
        const partner = squad && squad[0];
        const toward = partner && partner.pos.roomName !== creep.pos.roomName
            ? partner.pos.roomName
            : (creep.memory.misc && creep.memory.misc.stagingRoom !== creep.room.name
                ? creep.memory.misc.stagingRoom
                : undefined);
        return creep.moveToRoomExit(toward);
    }

    onDestFacingExit(creep, dest) {
        return this.posFacesDest(creep.pos, dest || creep.memory.destination);
    }

    posFacesDest(pos, dest) {
        if (!pos || !dest) return false;
        const dir = exitDirectionTo(pos.roomName, dest);
        if (!dir) return false;
        if (dir === TOP) return pos.y === 0;
        if (dir === BOTTOM) return pos.y === 49;
        if (dir === LEFT) return pos.x === 0;
        if (dir === RIGHT) return pos.x === 49;
        return false;
    }

    // Dest-side tiles the front column/row would land on. Terrain always;
    // structures only with vision.
    destFrontOpen(dest, dir, lx, ly, orientation) {
        if (!dest) return false;
        const offsets = QUAD_OFFSETS[orientation] || [];
        const staging = [{x: lx, y: ly}];
        for (let i = 0; i < offsets.length; i++) {
            const {dx, dy} = offsets[i];
            if ((dir === RIGHT || dir === LEFT) && dx === 0) staging.push({x: lx, y: ly + dy});
            else if ((dir === TOP || dir === BOTTOM) && dy === 0) staging.push({x: lx + dx, y: ly});
        }
        if (staging.length < 2) return false;
        const terrain = Game.map.getRoomTerrain(dest);
        const destRoom = Game.rooms[dest];
        for (let i = 0; i < staging.length; i++) {
            let dx = staging[i].x;
            let dy = staging[i].y;
            if (dir === RIGHT) dx = 0;
            else if (dir === LEFT) dx = 49;
            else if (dir === TOP) dy = 49;
            else dy = 0;
            if (dx < 0 || dx > 49 || dy < 0 || dy > 49) return false;
            if (terrain.get(dx, dy) === TERRAIN_MASK_WALL) return false;
            if (destRoom && new RoomPosition(dx, dy, dest).checkForImpassible(false, true)) return false;
        }
        return true;
    }

    squadSplitAcrossDest(creep, dest) {
        dest = dest || creep.memory.destination;
        if (!dest) return false;
        const members = this.squadForWave(creep);
        let inDest = 0;
        let inOther = 0;
        for (let i = 0; i < members.length; i++) {
            if (!members[i]) continue;
            if (members[i].pos.roomName === dest) inDest++;
            else inOther++;
        }
        return inDest > 0 && inOther > 0;
    }

    squadSplitAcrossRooms(creep) {
        const members = this.squadForWave(creep);
        let room = null;
        for (let i = 0; i < members.length; i++) {
            if (!members[i]) continue;
            if (!room) room = members[i].pos.roomName;
            else if (members[i].pos.roomName !== room) return true;
        }
        return false;
    }

    inwardMoveDir(pos) {
        const inward = this.entryInward(pos);
        if (!inward) return 0;
        if (inward.dx === 1) return RIGHT;
        if (inward.dx === -1) return LEFT;
        if (inward.dy === 1) return BOTTOM;
        if (inward.dy === -1) return TOP;
        return 0;
    }

    shouldPreHeal(creep) {
        const dest = creep.memory.destination;
        if (!dest) return false;
        // Once in dest, healInRange picks wounded squadmates. Forcing heal(self)
        // here left the front row topping themselves while the back row entered.
        if (creep.pos.roomName === dest) return false;
        if (this.onDestFacingExit(creep, dest)) return true;
        if (this.squadSplitAcrossDest(creep, dest)) return true;
        const leader = creep.memory.leader ? creep : Game.getObjectById(creep.memory.groupLeader);
        if (leader && leader.id !== creep.id && this.onDestFacingExit(leader, dest)
            && formationRange(creep.pos, leader.pos) <= 1) return true;
        return false;
    }

    onRoomExitTile(pos) {
        return !!(pos && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49));
    }

    edgeDepth(pos) {
        if (!pos) return 99;
        const dx = pos.x < 49 - pos.x ? pos.x : 49 - pos.x;
        const dy = pos.y < 49 - pos.y ? pos.y : 49 - pos.y;
        return dx < dy ? dx : dy;
    }

    inlandDir(pos) {
        if (!pos) return 0;
        const dx = pos.x < 49 - pos.x ? pos.x : 49 - pos.x;
        const dy = pos.y < 49 - pos.y ? pos.y : 49 - pos.y;
        if (dx > 2 && dy > 2) return 0;
        if (dy <= dx && dy <= 2) return pos.y < 25 ? BOTTOM : TOP;
        if (dx <= 2) return pos.x < 25 ? RIGHT : LEFT;
        return 0;
    }

    forwardNeighbor(roomName, dest) {
        if (!roomName || !dest || roomName === dest || !Game.map || !Game.map.describeExits) return null;
        const exits = Game.map.describeExits(roomName) || {};
        let best = null;
        let bestD = Game.map.getRoomLinearDistance(roomName, dest);
        for (const key in exits) {
            const name = exits[key];
            const d = Game.map.getRoomLinearDistance(name, dest);
            if (d < bestD) {
                bestD = d;
                best = name;
            }
        }
        return best;
    }

    quadLeader(creep) {
        if (!creep || !creep.memory) return creep;
        if (creep.memory.leader) return creep;
        const id = creep.memory.groupLeader;
        const leader = id && Game.getObjectById(id);
        return (leader && leader.memory) ? leader : creep;
    }

    // One findRoute for the squad, stored on the leader. Followers read it.
    sharedHop(creep) {
        const leader = this.quadLeader(creep);
        const book = leader && leader.memory;
        const dest = book && book.destination;
        if (!dest || !creep.pos) return null;
        if (!book.misc) book.misc = {};
        let bag = book.misc.quadHops;
        if (!bag || bag.dest !== dest || !bag.steps) {
            const origin = (book.misc.formColony) || book.colony || leader.pos.roomName;
            let route = null;
            try {
                if (Game.map && Game.map.findRoute) route = Game.map.findRoute(origin, dest);
            } catch (e) { route = null; }
            bag = {dest: dest, steps: require('siegeSquad').indexQuadRoute(origin, route)};
            book.misc.quadHops = bag;
        }
        return bag.steps[creep.pos.roomName] || null;
    }

    routeExitTile(creep) {
        const dest = creep.memory && creep.memory.destination;
        if (!dest || !creep.pos || creep.pos.roomName === dest) return null;
        const hop = this.sharedHop(creep);
        if (hop) return new RoomPosition(hop.x, hop.y, creep.pos.roomName);
        const next = this.forwardNeighbor(creep.pos.roomName, dest);
        if (!next) return null;
        const dir = exitDirectionTo(creep.pos.roomName, next);
        const tile = dir && require('siegeSquad').quadExitTile(dir);
        if (!tile) return null;
        return new RoomPosition(tile.x, tile.y, creep.pos.roomName);
    }

    oneOffForward(pos, dest) {
        if (!pos || !dest || this.edgeDepth(pos) > 1) return false;
        const next = this.forwardNeighbor(pos.roomName, dest);
        const dir = next && exitDirectionTo(pos.roomName, next);
        if (dir === TOP) return pos.y <= 1;
        if (dir === BOTTOM) return pos.y >= 48;
        if (dir === LEFT) return pos.x <= 1;
        if (dir === RIGHT) return pos.x >= 48;
        return false;
    }

    holdInsideTarget(creep) {
        // The engine inlands anyone on the arrival edge (issueOne pack on
        // x/y 0 or 49). A follower moveOpen here was a second engine intent
        // on every room hop (dojo SB-24 r17 seed 1: 3 multi-moves, one per
        // crossing). Followers do not move; the leader's run issues the step.
        return false;
    }

    // Engine-owned no-progress reform (squadEngine plan): when the leader's
    // sq counter forces a reform, the engine issues every body's step this
    // tick. A solo shibMove here would be a second issuer and can cancel
    // the slot step. Low-tower only; other waves keep the solo catch-up.
    lowTowerNoProgress(leader) {
        if (!leader || !leader.memory || !this.lowTowerWave(leader)) return false;
        const sq = leader.memory.sq || {};
        return !!(sq.forceReform || (sq.noProgress || 0) >= 5);
    }

    // More than one room behind the leader: walk the shared exit alone.
    catchUpRoute(creep, leader) {
        if (!this.isSquadCommitted(creep) || !leader || !leader.pos || !creep.pos || !Game.map) return false;
        // Low-tower transit is engine-owned across any room gap: a solo
        // shibMove here oscillated against the engine catch-up step
        // (lowtower-1-def) and left the follower bouncing at the door.
        if (this.lowTowerTransit()) return false;
        if (this.lowTowerNoProgress(leader)) return false;
        // Low-tower waves are engine-owned even when transit has been
        // released for a prior wave: a solo shibMove here splits the
        // 2x2 at the border (2+2). The engine catch-up mode moves
        // stragglers toward the goal room instead.
        const ltMove = this.lowTowerMovement(creep);
        if (ltMove && (ltMove.held || ltMove.mode === 'recover')) return false;
        if (this.lowTowerWave(creep)) return false;
        const gap = Game.map.getRoomLinearDistance(creep.pos.roomName, leader.pos.roomName);
        // Dojo SB-24: a follower on the arrival edge of the leader's own room
        // took this solo walk as well as the engine's pack move the same tick
        // (440 multi-move asserts in one batch) and bounced back over the exit.
        // In the leader's room the engine moves the body; only stragglers in
        // another room walk alone.
        if (gap === 0 && creep.pos.roomName === leader.pos.roomName) return false;
        // Mid-crossing (one room apart) the engine drives the split quad too.
        // The solo walk sent bodies that had just landed in W0N3 on to its far
        // exit while the pack pulled them back: 263 multi-moves and a crossing
        // that reopened every ~10 ticks at the narrow W0N2 north exit.
        if (gap === 1) return false;
        const destRoom = creep.memory && creep.memory.destination;
        const onSide = this.edgeDepth(creep.pos) <= 1 && !(destRoom && this.oneOffForward(creep.pos, destRoom));
        if (gap <= 1 && !onSide) return false;
        const tile = this.routeExitTile(creep);
        if (!tile) return false;
        creep.shibMove(tile, {range: 0, forceSolo: true});
        return true;
    }

    // A committed or forming body on the west wall is not on the way north.
    // The engine owns that step. A follower inland / shibMove here plus the
    // assemble or pack intent is a multi-move (dojo SB-24 r17).
    steerOffSideEdge(creep) {
        return false;
    }

    squadLeaving(creep, leader) {
        const flag = (c) => c && c.memory && ((c.memory.misc && c.memory.misc.siegeLeave) || c.memory.retreating);
        return !!(flag(creep) || flag(leader));
    }

    squadOnDestExit(creep) {
        const dest = creep.memory.destination;
        if (!dest) return false;
        const members = this.squadForWave(creep);
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (m && m.pos.roomName === dest && this.onRoomExitTile(m.pos)) return true;
        }
        return false;
    }

    // Packed dest hop / inward slide. shibSquadStep refuses the step when the
    // next footprint does not fit, which is how we occupy "as much as fits":
    // full 2×2 off the exit, 2×2 still on dest-exit, or 2 dest-exit + 2 staging.
    stepFormationIntoDest(creep) {
        const dest = creep.memory.destination;
        if (!dest || !creep.shibSquadStep) return false;
        const dir = creep.room.name === dest
            ? this.inwardMoveDir(creep.pos)
            : exitDirectionTo(creep.room.name, dest);
        if (!dir) return false;
        // Dest structures need vision; dest terrain does not. RCL7 has no
        // observers — hop terrain-open landings. Hidden ramparts fail the
        // move and we stay packed (chip once a scout/gap gives vision).
        return !!creep.shibSquadStep(dir);
    }

    // Dest-exit column inland: both front-row bodies leave dest-exit so the
    // back row can hop, then the packed 2×2 steps off dest-exit together.
    stepOffDestExit(creep) {
        if (this.stepFormationIntoDest(creep)) return true;
        const dest = creep.memory.destination;
        if (!dest || creep.room.name !== dest) return false;
        const inward = this.inwardMoveDir(creep.pos);
        if (!inward) return false;
        const wave = this.squadForWave(creep);
        let moved = false;
        for (let i = 0; i < wave.length; i++) {
            const c = wave[i];
            if (!c || c.fatigue || c.pos.roomName !== dest) continue;
            if (!this.onRoomExitTile(c.pos)) continue;
            const next = posAfterMove(c.pos, inward);
            if (!next || next.roomName !== dest || next.checkForImpassible(false, false)) continue;
            if (c.move(inward) === OK) moved = true;
        }
        return moved;
    }

    // Wait for the rest of a live waitFor-4 before hopping. Two on the pad
    // while two are still a room back must not enter as a hug-duo.
    quadPresentForEntry(creep, squad) {
        if (!this.isQuad(creep)) return true;
        const dest = creep.memory.destination;
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        const wave = (squad && creep.memory.leader) ? squad.concat(creep) : this.squadForWave(creep);
        let live = 0;
        let present = 0;
        for (let i = 0; i < wave.length; i++) {
            const c = wave[i];
            if (!c) continue;
            live++;
            if (c.room.name === creep.room.name || (dest && c.room.name === dest)) present++;
        }
        const need = waitFor >= 4 ? 4 : 3;
        if (live >= need && present < need) return false;
        return present >= 3;
    }

    // Dest-edge landings of the 2×2 front column/row. Used for tower scoring
    // and destFrontOpen.
    destFrontLandings(dest, dir, lx, ly, orientation) {
        const out = [];
        const add = (sx, sy) => {
            let dx = sx;
            let dy = sy;
            if (dir === RIGHT) dx = 0;
            else if (dir === LEFT) dx = 49;
            else if (dir === TOP) dy = 49;
            else dy = 0;
            if (dx < 0 || dx > 49 || dy < 0 || dy > 49) return;
            out.push({x: dx, y: dy});
        };
        add(lx, ly);
        const offsets = QUAD_OFFSETS[orientation] || [];
        for (let i = 0; i < offsets.length; i++) {
            const {dx, dy} = offsets[i];
            if ((dir === RIGHT || dir === LEFT) && dx === 0) add(lx, ly + dy);
            else if ((dir === TOP || dir === BOTTOM) && dy === 0) add(lx + dx, ly);
        }
        return out;
    }

    exitPadTowerDmg(dest, dir, lx, ly, orientation) {
        const destRoom = Game.rooms[dest];
        if (!destRoom) return 0;
        const towers = (destRoom.towers || []).filter((t) => {
            try {
                return t.store && t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST;
            } catch (e) {
                return false;
            }
        });
        if (!towers.length) return 0;
        const landings = this.destFrontLandings(dest, dir, lx, ly, orientation);
        let worst = 0;
        for (let i = 0; i < landings.length; i++) {
            const pos = new RoomPosition(landings[i].x, landings[i].y, dest);
            let dmg = 0;
            for (let t = 0; t < towers.length; t++) {
                const range = pos.getRangeTo(towers[t]);
                dmg += (typeof TOWER_POWER_FROM_RANGE === 'function')
                    ? TOWER_POWER_FROM_RANGE(range, TOWER_POWER_ATTACK)
                    : (range <= 5 ? 600 : range < 20 ? 600 - 450 * (range - 5) / 15 : 150);
            }
            if (dmg > worst) worst = dmg;
        }
        return worst;
    }

    // Packed 2×2: op bookkeeping only, then step the formation as one.
    leadPackedQuad(creep) {
        if (creep.memory.operation === 'stronghold') {
            creep.strongholdAttack({squadMove: true});
            if (creep.memory.operation !== 'stronghold') return;
        } else if (creep.memory.operation === 'roomDenial') {
            creep.denyRoom({squadMove: true});
            if (creep.memory.operation !== 'roomDenial') return;
        }

        if (creep.memory.destination && creep.room.name === creep.memory.destination) {
            if (creep.memory.quadSnake && (this.squadOnDestExit(creep) || this.squadSplitAcrossDest(creep))) {
                if (this.stepOffDestExit(creep)) return;
            }
            if (this.holdForQuadWiden(creep)) return;

            const canTank = this.canTankLiveTowers(creep);
            const width = this.isQuad(creep) ? 2 : 1;
            // Until a 2-wide (quad) / 1-wide (duo) hole exists, keep the border
            // wall as the target even if a creep is closer. Cannot-tank never
            // closes to range 1 under live towers.
            if (!canTank || !this.hasOpenFormationGap(creep)) {
                const barrier = this.pickBorderBreachTarget(creep, width)
                    || this.closestBarrierInRange(creep, 3, this.siegeGoal(creep));
                if (this.applyBreachTarget(creep, barrier)) {
                    const range = this.siegeCloseRange(creep, barrier);
                    if (creep.pos.getRangeTo(barrier) > range) this.leaderTransit(barrier, {range});
                    return;
                }
                if (!canTank) {
                    if (typeof Memory !== 'undefined' && Memory._siegeOldTank) {
                        creep._siegeIdle = 'cannotTank';
                        return;
                    }
                    if (this.stepSiegePlan(creep)) return;
                    // On the work tile the step is "dismantle", not a freeze.
                    if (this.onWorkTile(creep)) return;
                    creep._siegeIdle = 'cannotTank';
                    return;
                }
            }

            if (this.followWorkTile(creep)) return;

            let hostile;
            if (creep.memory.operation === 'stronghold' && creep.pickStrongholdTarget) {
                hostile = creep.pickStrongholdTarget();
            } else {
                hostile = Game.getObjectById(creep.memory.target) || creep.findClosestEnemy(false, false);
            }
            if (hostile) {
                creep.memory.target = hostile.id;
                const moved = this.advancePackedQuad(creep, hostile);
                if (moved === false && creep._squadStepHot !== Game.time) {
                    creep.memory.quadPathBlocked = true;
                    this.applyPathBlockedBreach(creep);
                } else if (moved) {
                    creep.memory.quadPathBlocked = undefined;
                }
                return;
            }
            if (creep.memory.operation === 'stronghold') return;
            if (creep.room.controller && creep.pos.getRangeTo(creep.room.controller) > 5) {
                const moved = this.leaderTransit(creep.room.controller, {range: 4});
                if (moved === false && creep._squadStepHot !== Game.time) {
                    creep.memory.quadPathBlocked = true;
                    this.applyPathBlockedBreach(creep);
                } else if (moved) {
                    creep.memory.quadPathBlocked = undefined;
                }
                return;
            }
            return;
        }

        if (creep.memory.destination) {
            return this.transitToOpTarget(creep);
        }

        if (creep.memory.operation) return this.operationManagement();
        return creep.handleMilitaryCreep();
    }

    liveHostileTowers() {
        const towers = this.room.towers || [];
        const out = [];
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            const o = t.safeOwnerName ? t.safeOwnerName() : (t.owner && t.owner.username);
            if (!o || FRIENDLIES.includes(o)) continue;
            if (t.store && t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST) out.push(t);
        }
        return out;
    }

    towerOperateMultiplier(tower) {
        if (!tower || !tower.effects || !tower.effects.length) return 1;
        let op;
        for (let i = 0; i < tower.effects.length; i++) {
            if (tower.effects[i].effect === PWR_OPERATE_TOWER) {
                op = tower.effects[i];
                break;
            }
        }
        if (!op || !op.level || !POWER_INFO[PWR_OPERATE_TOWER]) return 1;
        return 1 + (POWER_INFO[PWR_OPERATE_TOWER].effect[op.level - 1] / 100);
    }

    liveTowerDumpAt(pos, towers) {
        let dump = 0;
        if (!pos) return 0;
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            if (!t || !t.pos || t.pos.roomName !== pos.roomName) continue;
            const range = pos.getRangeTo(t);
            const base = (typeof TOWER_POWER_FROM_RANGE === 'function')
                ? TOWER_POWER_FROM_RANGE(range, TOWER_POWER_ATTACK)
                : (range <= 5 ? 600 : range < 20 ? 600 - 450 * (range - 5) / 15 : 150);
            dump += base * this.towerOperateMultiplier(t);
        }
        return dump;
    }

    canTankLiveTowers(creep) {
        if (creep._tankTowersTick === Game.time) return creep._tankTowers;
        const towers = this.liveHostileTowers();
        let result = true;
        if (towers.length) {
            const squad = this.getSquad().concat(creep);
            const bodies = [];
            let hps = 0;
            let inc = 0;
            for (let i = 0; i < squad.length; i++) {
                const c = squad[i];
                if (!c || !c.pos) continue;
                const ap = abilityPower(c.body);
                let toughHits = 0;
                const body = c.body || [];
                for (let p = 0; p < body.length; p++) {
                    if (body[p] && body[p].hits > 0 && body[p].type === TOUGH) toughHits += body[p].hits;
                }
                const raw = this.liveTowerDumpAt(c.pos, towers);
                if (c === creep) inc = raw;
                hps += ap.heal || 0;
                const modeled = this.modeledTowers(creep, squad);
                const dump = (modeled && modeled[i] != null) ? modeled[i] : raw * this.towerShare(c);
                bodies.push({
                    pos: c.pos,
                    heal: ap.heal || 0,
                    rangedHeal: ap.rangedHeal || 0,
                    toughHits: toughHits,
                    toughMod: ap.damageMultiplier || 1,
                    dump: dump
                });
            }
            creep._siegeHps = hps;
            creep._siegeInc = Math.round(inc);
            creep._siegeSampleTick = Game.time;
            // Hottest tile used to be paired with the smallest tough pool, so a
            // wounded creep on a cold tile vetoed a healthy creep near the tower.
            result = squadCanTankTowerDumps(bodies, (a, b) => formationRange(a.pos, b.pos));
        }
        creep._tankTowersTick = Game.time;
        creep._tankTowers = result;
        return result;
    }

    // Packed dest combat stays in dest. Cannot-tank used to path to staging
    // (range-7 tower kite) then hop back in, bouncing forever. Ranged chips
    // at range 3. Melee has no ranged shot, so it closes to range 1 and swings.
    // Never chase a creep off the strip when we cannot tank and there is no wall.
    advancePackedQuad(creep, hostile) {
        if (!this.canTankLiveTowers(creep)) {
            if (this.stepSiegePlan(creep)) return true;
            if (!(typeof Memory !== 'undefined' && Memory._siegeOldTank) && this.onWorkTile(creep)) return true;
            const barrier = this.pickBorderBreachTarget(creep, this.isQuad(creep) ? 2 : 1)
                || this.closestBarrierInRange(creep, 3, this.siegeGoal(creep));
            if (this.applyBreachTarget(creep, barrier)) {
                const chipRange = this.siegeCloseRange(creep, barrier);
                if (creep.pos.getRangeTo(barrier) > chipRange) {
                    return this.leaderTransit(barrier, {range: chipRange});
                }
                return;
            }
            creep._siegeIdle = 'cannotTank';
            return;
        }
        if (this.followWorkTile(creep)) return true;
        const range = this.siegeCloseRange(creep, hostile);
        return this.leaderTransit(hostile, {range});
    }

    // Destination siege: stick to one structure that has a flush 2×2 and
    // publish that tile as the work-tile objective. Returns true when the
    // shot target is that structure. Memory._siegeOldTank keeps the chase.
    holdSiegeStick(creep) {
        if (typeof Memory !== 'undefined' && Memory._siegeOldTank) return false;
        const opName = creep.memory && creep.memory.operation;
        if (opName !== 'roomDenial' && opName !== 'stronghold') return false;
        const dest = creep.memory.destination;
        if (!dest || !creep.room || creep.room.name !== dest || !creep.pos) return false;
        try {
            require('siegeTile').remember(dest, creep._siegeHps || 0, {
                engage: true,
                fromX: creep.pos.x,
                fromY: creep.pos.y,
                creepDamage: (x, y) => this.forecastCreepDamage(creep, {x: x, y: y, roomName: dest}),
                dps: this.squadOutput(creep),
            });
        } catch (e) {
            return false;
        }
        const stick = Memory.targetRooms && Memory.targetRooms[dest] && Memory.targetRooms[dest].stick;
        if (!stick || !stick.id) return false;
        const target = Game.getObjectById(stick.id);
        if (!target) return false;
        creep.memory.target = stick.id;
        return true;
    }

    // Siege with a planned 2×2 walks to that tile instead of the closest
    // enemy. On the tile, stay and dismantle. A hot tile steps back.
    followWorkTile(creep) {
        if (typeof Memory !== 'undefined' && Memory._siegeOldTank) return false;
        const op = creep.memory && creep.memory.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return false;
        const dest = creep.memory.destination;
        if (!dest || creep.room.name !== dest) return false;
        let tile = null;
        try {
            tile = require('siegeTile').remember(dest, creep._siegeHps || 0);
        } catch (e) {
            return false;
        }
        if (!tile) return false;
        // Stale work tile: the structure it was chosen against (the stick)
        // is gone (tower destroyed). Do not hold/move the squad onto that
        // plain tile; fall through so target selection advances to the
        // next hostile structure or approach tile.
        const stickOp = typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
        if (stickOp && stickOp.stick && stickOp.stick.id && !Game.getObjectById(stickOp.stick.id)) return false;
        const dist = Math.max(Math.abs(creep.pos.x - tile.x), Math.abs(creep.pos.y - tile.y));
        if (dist > 0) {
            // The next-step gate refuses a lethal tile on the way in.
            this.leaderTransit(new RoomPosition(tile.x, tile.y, dest), {range: 0});
            return true;
        }
        this.stepSiegePlan(creep);
        return true;
    }

    onWorkTile(creep) {
        const dest = creep.memory && creep.memory.destination;
        const op = dest && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
        const tile = op && op.workTile;
        if (!tile || !creep.pos || creep.room.name !== dest) return false;
        return Math.max(Math.abs(creep.pos.x - tile.x), Math.abs(creep.pos.y - tile.y)) === 0;
    }

    // One step along retreatDir, including the exit tile. Off the map, path
    // to the setup pad (staging, else the colony) instead of idling on the border.
    stepBackAlongRetreat(creep, tile) {
        let step = null;
        try {
            step = require('siegeTile').retreatStep(creep.pos.x, creep.pos.y, tile);
        } catch (e) {
            step = null;
        }
        if (step) {
            this.leaderTransit(new RoomPosition(step.x, step.y, creep.room.name), {range: 0});
            return true;
        }
        const staging = creep.memory.misc && creep.memory.misc.stagingRoom;
        const colony = creep.memory.colony;
        const pad = (staging && staging !== creep.room.name) ? staging
            : (colony && colony !== creep.room.name ? colony : null);
        if (!pad) {
            creep._siegeIdle = 'stepBack';
            return true;
        }
        this.leaderTransit(new RoomPosition(25, 25, pad), {range: 22});
        return true;
    }

    rampartOccupiedByMelee(rampart) {
        if (!rampart || !rampart.pos) return false;
        const creeps = rampart.pos.lookFor(LOOK_CREEPS);
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (c && !c.my && c.hasActiveBodyparts(ATTACK)) return true;
        }
        return false;
    }

    // Walls/empty ramparts: range 1 with the group. A melee defender on the
    // rampart keeps us at 3 so we do not walk into the ATTACK hit.
    barrierApproachRange(target) {
        if (!target) return 3;
        if (target.structureType === STRUCTURE_WALL) return 1;
        if (target.structureType === STRUCTURE_RAMPART) {
            return this.rampartOccupiedByMelee(target) ? 3 : 1;
        }
        if (target.pos && target.pos.checkForRampart) {
            const rampart = target.pos.checkForRampart();
            if (rampart && !rampart.my && !rampart.isPublic) {
                return this.rampartOccupiedByMelee(rampart) ? 3 : 1;
            }
        }
        return 3;
    }

    // Ranged: can-tank walks to barrierApproachRange (1 on an empty wall, 3 on a
    // manned rampart). Cannot-tank stays at 3 and still chips. Melee cannot
    // chip at 3, including a manned rampart, so it always stands in ATTACK range.
    siegeCloseRange(creep, target) {
        if (this.isMeleeLoadout(creep)) return 1;
        const close = this.barrierApproachRange(target);
        if (this.canTankLiveTowers(creep)) return close;
        return Math.max(3, close);
    }

    // Hostile wall/rampart on a tile, or null. Lower-hits structure first when
    // both sit on the same tile — that one dies sooner and we retarget the rest.
    hostileBarrierAt(pos) {
        const structs = pos.lookFor(LOOK_STRUCTURES);
        let best = null;
        for (let i = 0; i < structs.length; i++) {
            const s = structs[i];
            if (s.structureType === STRUCTURE_WALL) {
                if (s.my) continue;
            } else if (s.structureType === STRUCTURE_RAMPART) {
                if (s.my || s.isPublic) continue;
                try {
                    if (s.owner && FRIENDLIES.includes(s.owner.username)) continue;
                } catch (e) {
                }
            } else continue;
            if (!best || s.hits < best.hits) best = s;
        }
        return best;
    }

    clearQuadSnake(creep) {
        if (creep.memory.quadSnake) creep.memory.quadSnake = undefined;
        if (creep.memory.quadSnakeDir) creep.memory.quadSnakeDir = undefined;
    }

    // Just inside a dest exit: [exit][one walkable][barrier line].
    entryInward(pos) {
        if (pos.x <= 2) return {dx: 1, dy: 0};
        if (pos.x >= 47) return {dx: -1, dy: 0};
        if (pos.y <= 2) return {dx: 0, dy: 1};
        if (pos.y >= 47) return {dx: 0, dy: -1};
        return null;
    }

    pinnedSquadBreach(creep) {
        const id = creep.memory && creep.memory.squadBreach;
        if (!id || typeof Game.getObjectById !== 'function') return null;
        const barrier = Game.getObjectById(id);
        if (!barrier || !barrier.hits || !barrier.pos || barrier.pos.roomName !== creep.room.name) {
            creep.memory.squadBreach = undefined;
            return null;
        }
        return barrier;
    }

    applyBreachTarget(creep, barrier) {
        if (!barrier) return false;
        creep.memory.target = barrier.id;
        creep.memory.quadWiden = true;
        return true;
    }

    // Open a gap in a border wall. Duos need 1 tile; quads need 2 adjacent
    // tiles so the 2×2 can step off the strip into the room.
    pickBorderBreachTarget(creep, width) {
        const inward = this.entryInward(creep.pos);
        if (!inward) return null;
        const room = creep.room;
        const along = inward.dx !== 0 ? {dx: 0, dy: 1} : {dx: 1, dy: 0};
        const cx = creep.pos.x;
        const cy = creep.pos.y;
        let best = null;
        let bestScore = Infinity;

        for (let step = 1; step <= 2; step++) {
            const wx = cx + inward.dx * step;
            const wy = cy + inward.dy * step;
            let foundOnThisLine = false;
            for (let k = -4; k <= 4; k++) {
                const x = wx + along.dx * k;
                const y = wy + along.dy * k;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const barrier = this.hostileBarrierAt(new RoomPosition(x, y, room.name));
                if (!barrier || !this.mayChip(creep, barrier)) continue;
                if (creep.pos.getRangeTo(barrier) > 3) continue;
                foundOnThisLine = true;
                let score = barrier.hits + Math.abs(k) * 1e5;
                if (width >= 2) {
                    const nx = x + along.dx;
                    const ny = y + along.dy;
                    let pairOpen = 0;
                    let pairHits = barrier.hits;
                    if (nx >= 1 && nx <= 48 && ny >= 1 && ny <= 48) {
                        const npos = new RoomPosition(nx, ny, room.name);
                        const nb = this.hostileBarrierAt(npos);
                        if (nb) pairHits += nb.hits;
                        else if (room.getTerrain().get(nx, ny) !== TERRAIN_MASK_WALL
                            && !npos.checkForImpassible(false, true)) {
                            pairOpen = 1;
                        }
                    }
                    score = (1 - pairOpen) * 1e12 + pairHits + Math.abs(k) * 1e5;
                }
                if (score < bestScore) {
                    bestScore = score;
                    best = barrier;
                }
            }
            if (foundOnThisLine) break;
        }
        return best;
    }

    // True once dest-inward 1–2 steps have a formation-sized hole (quad: 2
    // adjacent walkable tiles; duo: 1). Interior of dest is already open.
    hasOpenFormationGap(creep) {
        const inward = this.entryInward(creep.pos);
        if (!inward) return true;
        const room = creep.room;
        const terrain = room.getTerrain();
        const along = inward.dx !== 0 ? {dx: 0, dy: 1} : {dx: 1, dy: 0};
        const width = this.isQuad(creep) ? 2 : 1;
        const cx = creep.pos.x;
        const cy = creep.pos.y;
        const walkable = (x, y) => {
            if (x < 1 || x > 48 || y < 1 || y > 48) return false;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
            const pos = new RoomPosition(x, y, room.name);
            if (this.hostileBarrierAt(pos)) return false;
            return !pos.checkForImpassible(false, true);
        };
        for (let step = 1; step <= 2; step++) {
            const wx = cx + inward.dx * step;
            const wy = cy + inward.dy * step;
            for (let k = -4; k <= 4; k++) {
                const x = wx + along.dx * k;
                const y = wy + along.dy * k;
                if (!walkable(x, y)) continue;
                if (width < 2) return true;
                if (walkable(x + along.dx, y + along.dy)) return true;
            }
        }
        return false;
    }

    applyPathBlockedBreach(creep) {
        if (this.isQuad(creep)) {
            this.pickQuadWidenTarget(creep, false);
            return;
        }
        const barrier = this.pickBorderBreachTarget(creep, 1)
            || this.closestBarrierInRange(creep, 3, this.siegeGoal(creep));
        this.applyBreachTarget(creep, barrier);
    }

    // Tower or spawn we are breaking toward. Stick wins when the siege tile
    // already chose one.
    siegeGoal(creep) {
        const dest = creep.memory && creep.memory.destination;
        const op = dest && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
        const stick = op && op.stick && typeof Game.getObjectById === 'function' && Game.getObjectById(op.stick.id);
        if (stick && stick.pos && stick.pos.roomName === creep.room.name) return stick;
        let best = null;
        let bestD = 99;
        const consider = (list) => {
            const arr = list || [];
            for (let i = 0; i < arr.length; i++) {
                const s = arr[i];
                if (!s || !s.pos || s.my || s.pos.roomName !== creep.room.name) continue;
                const d = creep.pos.getRangeTo(s);
                if (d < bestD) {
                    bestD = d;
                    best = s;
                }
            }
        };
        consider(creep.room && creep.room.towers);
        if (!best) consider(creep.room && creep.room.spawns);
        return best;
    }

    closestBarrierInRange(creep, range, goal) {
        let best = null;
        let bestScore = Infinity;
        const room = creep.room;
        const {x, y} = creep.pos;
        const goalPos = goal && (goal.pos || goal);
        const myGoal = goalPos && goalPos.x != null && creep.pos.getRangeTo
            ? creep.pos.getRangeTo(goalPos) : null;
        for (let dx = -range; dx <= range; dx++) {
            for (let dy = -range; dy <= range; dy++) {
                const tx = x + dx;
                const ty = y + dy;
                if (tx < 1 || tx > 48 || ty < 1 || ty > 48) continue;
                const barrier = this.hostileBarrierAt(new RoomPosition(tx, ty, room.name));
                if (!barrier || !this.mayChip(creep, barrier)) continue;
                const cheb = Math.max(Math.abs(dx), Math.abs(dy));
                let score;
                if (myGoal != null && barrier.pos) {
                    const its = barrier.pos.getRangeTo(goalPos);
                    const toward = its < myGoal ? 0 : 1e15;
                    score = toward + (barrier.hits || 0) * 1000 + its;
                } else {
                    score = cheb * 1e12 + (barrier.hits || 0);
                }
                if (score < bestScore) {
                    bestScore = score;
                    best = barrier;
                }
            }
        }
        return best;
    }

    // Walkable tile in a 1-wide wall gap: both east-west or both north-south
    // neighbors are barriers/terrain. A 2-wide opening fails this, which is
    // when a packed 2×2 can step through.
    isWallPuncture(x, y, room, terrain) {
        const blocked = (tx, ty) => {
            if (tx < 0 || tx > 49 || ty < 0 || ty > 49) return true;
            if (terrain.get(tx, ty) === TERRAIN_MASK_WALL) return true;
            return !!this.hostileBarrierAt(new RoomPosition(tx, ty, room.name));
        };
        return (blocked(x, y - 1) && blocked(x, y + 1)) || (blocked(x - 1, y) && blocked(x + 1, y));
    }

    // Sit at siegeCloseRange of the barrier we're opening. Do not chase
    // through a 1-tile hole — the 2×2 still cannot follow.
    holdForQuadWiden(creep) {
        if (!creep.memory.quadWiden) return false;
        const gap = Game.getObjectById(creep.memory.target);
        if (!gap || !gap.hits) {
            creep.memory.quadWiden = undefined;
            return false;
        }
        // Hole is wide enough and we can tank: stop chipping leftover wall
        // and let dest combat walk the formation through.
        if (this.canTankLiveTowers(creep) && this.hasOpenFormationGap(creep)) {
            creep.memory.quadWiden = undefined;
            return false;
        }
        const range = this.siegeCloseRange(creep, gap);
        if (creep.pos.getRangeTo(gap) > range) this.leaderTransit(gap, {range});
        return true;
    }

    // Open a 2×2 in a punched outer wall. `partialOnly` keeps us on an existing
    // 1-tile hole (the stuck case). When transit fails with no hole, also start
    // a 2-wide breach instead of chipping a single tile.
    pickQuadWidenTarget(creep, partialOnly) {
        if (!this.isQuad(creep)) return false;
        const armedClose = this.room.hostileCreeps.some(c =>
            (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))
            && creep.pos.getRangeTo(c) <= 3
            && !c.pos.checkForRampart());
        if (armedClose) {
            creep.memory.quadWiden = undefined;
            return false;
        }

        const room = creep.room;
        const terrain = room.getTerrain();
        const lx = creep.pos.x;
        const ly = creep.pos.y;
        const goal = Game.getObjectById(creep.memory.target) || room.controller;
        const minX = Math.max(1, lx - 4);
        const maxX = Math.min(47, lx + 4);
        const minY = Math.max(1, ly - 4);
        const maxY = Math.min(47, ly + 4);
        const squadTiles = new Set();
        squadTiles.add(lx + ',' + ly);
        for (const id of creep.memory.squadMembers || []) {
            const m = Game.getObjectById(id);
            if (m && m.pos.roomName === room.name) squadTiles.add(m.pos.x + ',' + m.pos.y);
        }

        let bestBarrier = null;
        let bestScore = Infinity;

        for (let x = minX; x <= maxX; x++) {
            for (let y = minY; y <= maxY; y++) {
                const tiles = [
                    {x: x, y: y},
                    {x: x + 1, y: y},
                    {x: x, y: y + 1},
                    {x: x + 1, y: y + 1}
                ];
                let walkable = 0;
                let holeAwayFromUs = false;
                let blocked = false;
                const barriers = [];
                for (let i = 0; i < 4; i++) {
                    const t = tiles[i];
                    if (t.x > 48 || t.y > 48) {
                        blocked = true;
                        break;
                    }
                    if (terrain.get(t.x, t.y) === TERRAIN_MASK_WALL) {
                        blocked = true;
                        break;
                    }
                    const pos = new RoomPosition(t.x, t.y, room.name);
                    const barrier = this.hostileBarrierAt(pos);
                    if (barrier) {
                        if (this.mayChip(creep, barrier)) barriers.push(barrier);
                    } else if (!pos.checkForImpassible(false, true)) {
                        walkable++;
                        // A 1-wide punch has barriers on both opposite sides.
                        // Standing against a wall is not a puncture, and a
                        // 2-wide opening no longer is either — so we stop
                        // once the 2×2 can actually fit.
                        if (!squadTiles.has(t.x + ',' + t.y)
                            && this.isWallPuncture(t.x, t.y, room, terrain)) {
                            holeAwayFromUs = true;
                        }
                    } else {
                        blocked = true;
                        break;
                    }
                }
                if (blocked || !barriers.length) continue;
                if (partialOnly && (walkable < 1 || !holeAwayFromUs)) continue;

                let inShot = false;
                let weakest = barriers[0];
                let hits = 0;
                for (let i = 0; i < barriers.length; i++) {
                    hits += barriers[i].hits;
                    if (barriers[i].hits < weakest.hits) weakest = barriers[i];
                    if (creep.pos.getRangeTo(barriers[i]) <= 3) inShot = true;
                }
                if (!inShot && creep.pos.getRangeTo(new RoomPosition(x, y, room.name)) > 5) continue;

                let goalDist = 0;
                if (goal && goal.pos && goal.pos.roomName === room.name) {
                    goalDist = Math.abs(x + 0.5 - goal.pos.x) + Math.abs(y + 0.5 - goal.pos.y);
                }
                // Almost-open gaps first, then toward the goal, then cheaper walls.
                const score = (3 - walkable) * 1e12 + goalDist * 1e6 + hits;
                if (score < bestScore) {
                    bestScore = score;
                    bestBarrier = weakest;
                }
            }
        }

        if (!bestBarrier) {
            creep.memory.quadWiden = undefined;
            return false;
        }
        creep.memory.target = bestBarrier.id;
        creep.memory.quadWiden = true;
        return true;
    }

    // Back out the way we came (staging, then colony). fleeHome alone can
    // path a duo through the bunker; the follower snakes on lastPos.
    retreatSquad(creep) {
        this.noteSquad(creep, 'retreat', 'leave');
        this.noteDojoCombat(creep, true);
        this.writeSquadIntent(creep, 'retreat');
        if (!creep.memory.misc) creep.memory.misc = {};
        creep.memory.misc.siegeLeave = 1;
        if (creep.ensureDenialStaging) creep.ensureDenialStaging();
        return true;
    }

    squadRenewal(creep) {
        if (creep.memory.initialFormUp || creep.room.level < 7) return false;

        const squad = this.getSquad();

        // Renew leader if needed
        if (!creep.memory.hasBoosted && !creep.memory.boostAttempt && creep.handleRenewing(CREEP_LIFE_TIME * 0.8)) {
            return true;
        }

        // Renew any follower that needs it (predicate has side-effects; do not re-invoke)
        if (squad.some(c => c && !c.memory.hasBoosted && !c.memory.boostAttempt && c.handleRenewing(CREEP_LIFE_TIME * 0.8))) {
            return true;
        }
        return false;
    }

    hasFullSquad(creep) {
        if (creep.memory.initialFormUp || !creep.memory.misc?.waitFor) return true;

        // Op cancelled or safemode-converted to remoteDenial: forming waves
        // recycle at home. destOpLive is still true after safemode. A contested
        // remote stays live off spawnState, not targetRooms.
        const dest = creep.memory.destination;
        const siegeOp = creep.memory.operation === 'roomDenial' || creep.memory.operation === 'stronghold';
        const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        const destGone = dest && (siegeOp
            ? !this.destSiegeLive(dest)
            : (!this.destOpLive(dest) && !spawnState.contestDestLive(home, dest)));
        if (destGone && !['borderPatrol', 'guard', 'rebuild'].includes(creep.memory.operation)) {
            const atHome = !!(home && creep.room.name === home);
            const liveType = dest && (Memory.targetRooms[dest] || Memory.auxiliaryTargets[dest]);
            const liveOp = liveType && liveType.type;
            // Finished wave back at the colony: keep a boosted body for the next
            // combat spawn. Each member decides on its own tick. A live
            // remoteDenial conversion still takes over.
            if (!liveOp && atHome && idleMilitary.park(creep)) return false;
            if (!this.isSquadCommitted(creep) && atHome) return false;
            creep.memory.operation = liveOp === 'remoteDenial' ? 'remoteDenial'
                : (HARASSMENT_OPERATIONS ? 'harass' : 'borderPatrol');
            if (!creep.memory.misc) creep.memory.misc = {};
            creep.memory.misc.waitFor = 0;
        }

        // Two in dest: attack. Waiting for waitFor 4 (or a missing boostAttempt
        // flag) is what parks a tanking pair on the exit for a 3rd.
        if (this.canFightAsDuo(creep)) return true;

        const squad = this.getSquad();
        if (squad.some(c => !c.memory.boostAttempt)) return false;

        const liveCount = (creep.memory.squadMembers || []).length;
        return creep.memory.misc.waitFor <= liveCount + 1;
    }

    isFormationPacked(creeps, leader) {
        const live = [];
        for (let i = 0; i < creeps.length; i++) {
            if (creeps[i]) live.push(creeps[i]);
        }
        // Duo leftover: hug the leader.
        if (live.length < 3) {
            for (let i = 0; i < live.length; i++) {
                if (live[i].id === leader.id) continue;
                if (formationRange(live[i].pos, leader.pos) > 1) return false;
            }
            return true;
        }
        // Mid room hop: exact slots can miss after a room wrap. Adjacency is
        // enough to finish the slide instead of sitting 2-in / 2-out forever.
        // Same-room exit tiles still need exact slots — "on any exit" counted a
        // trailing-leader blob as packed and leaked the front row into dest.
        if (this.squadSplitAcrossRooms(leader)) {
            for (let i = 0; i < live.length; i++) {
                if (live[i].id === leader.id) continue;
                if (formationRange(live[i].pos, leader.pos) > 2) return false;
            }
            return live.length >= 3;
        }
        // 3-creep remnant: both followers on the L (cardinal slots), not a
        // line. A hug-only check counted a column as packed and never L-formed.
        // 4-creep: all three slots, not just a 2×2 blob. Blob-only let a
        // leader-at-the-back 2×2 walk onto dest and leak the front row.
        const squadSize = live.length >= 4 ? 4 : 3;
        const offsets = followerOffsets(leader.memory.squadOrientation || 0, squadSize);
        if (offsets.length) {
            let onSlot = 0;
            for (let i = 0; i < live.length; i++) {
                if (live[i].id === leader.id) continue;
                if (this.onFormationSlot(live[i].pos, leader.pos, offsets)) onSlot++;
                else if (formationRange(live[i].pos, leader.pos) > 1) return false;
            }
            return onSlot >= offsets.length;
        }

        for (let i = 0; i < live.length; i++) {
            for (let j = i + 1; j < live.length; j++) {
                if (formationRange(live[i].pos, live[j].pos) > 1) return false;
            }
        }
        return true;
    }

    onFormationSlot(pos, leaderPos, offsets) {
        for (let i = 0; i < offsets.length; i++) {
            if (this.matchesFormationOffset(pos, leaderPos, offsets[i].dx, offsets[i].dy)) return true;
        }
        return false;
    }

    matchesFormationOffset(pos, leaderPos, dx, dy) {
        const slot = offsetPos(leaderPos, dx, dy);
        return !!(slot && pos.roomName === slot.roomName && pos.x === slot.x && pos.y === slot.y);
    }

    findStaging(creep) {
        sweepFormupCaches();
        // Never search inside the dest — a clear 2×2 there is the bunker.
        // Interior packing at home fights the economy; dest-adjacent still uses
        // the dest-facing exit pad so the formation hops in together.
        const squadSize = (creep.memory.squadMembers || []).length + 1;
        if (creep.memory.destination && creep.room.name === creep.memory.destination) return null;

        const roomName = creep.room.name;
        const pos = creep.pos;
        const terrain = creep.room.getTerrain();
        const selfId = creep.id;

        const tileClear = (cx, cy, allowExit) => {
            const lo = allowExit ? 0 : 1;
            const hi = allowExit ? 49 : 48;
            if (cx < lo || cx > hi || cy < lo || cy > hi) return false;
            if (terrain.get(cx, cy) === TERRAIN_MASK_WALL) return false;
            return !new RoomPosition(cx, cy, roomName).checkForImpassible(false, true);
        };

        // Any of the four 2×2 facings. SE/NW-only missed a valid NE/SW pad
        // when the legacy leader corner was claimed.
        const footprintClear = (x, y, allowExit) => {
            if (!tileClear(x, y, allowExit)) return false;
            for (let o = 0; o < 4; o++) {
                const offsets = QUAD_OFFSETS[o];
                if (!offsets) continue;
                let ok = true;
                for (let i = 0; i < offsets.length; i++) {
                    if (!tileClear(x + offsets[i].dx, y + offsets[i].dy, allowExit)) {
                        ok = false;
                        break;
                    }
                }
                if (ok) return true;
            }
            return false;
        };
        const claimedByOther = (x, y) => {
            for (const id in stagingCache) {
                if (id === selfId) continue;
                const c = stagingCache[id];
                if (!c || c.none || c.x == null || c.roomName !== roomName || c.tick + STAGING_CACHE_TTL <= Game.time) continue;
                if (Math.abs(c.x - x) <= 1 && Math.abs(c.y - y) <= 1) return true;
            }
            return false;
        };

        const dest = creep.memory.destination;
        // Duos and a 1-wide quadSnake line up on the dest-facing tile. Packed
        // quads treat dest as another room — inland 2×2, then walk it.
        if ((this.snakesFormation(creep) || creep.memory.quadSnake) && dest && dest !== roomName
            && exitDirectionTo(roomName, dest)) {
            const exitSpot = this.findExitStaging(creep, dest, claimedByOther, tileClear);
            if (exitSpot) {
                stagingCache[selfId] = {x: exitSpot.x, y: exitSpot.y, tick: Game.time, roomName};
                if (exitSpot.orientation !== undefined) creep.memory.squadOrientation = exitSpot.orientation;
                return new RoomPosition(exitSpot.x, exitSpot.y, roomName);
            }
            stagingCache[selfId] = {none: true, tick: Game.time, roomName};
            return null;
        }

        // Snakes only need the dest-facing tile. An interior 2×2 pad is quad-only.
        if (this.snakesFormation(creep)) return null;

        // Dest-adjacent exit pad is allowed at home; an interior 2×2 pad is not.
        if (this.inHomeColony(creep) && !this.room.hostileCreeps.length) return null;

        const cached = stagingCache[selfId];
        if (cached && cached.tick + STAGING_CACHE_TTL > Game.time && cached.roomName === roomName) {
            if (cached.none) return null;
            if (footprintClear(cached.x, cached.y) && !claimedByOther(cached.x, cached.y)) {
                return new RoomPosition(cached.x, cached.y, roomName);
            }
        }

        // Spiral search outward (very cheap)
        for (let r = 0; r <= 30; r++) {
            for (let dx = -r; dx <= r; dx++) {
                for (let dy = -r; dy <= r; dy++) {
                    if (Math.abs(dx) < r && Math.abs(dy) < r) continue;

                    const x = pos.x + dx;
                    const y = pos.y + dy;
                    if (x < 1 || x > 48 || y < 1 || y > 48) continue;

                    if (footprintClear(x, y) && !claimedByOther(x, y)) {
                        stagingCache[selfId] = {x, y, tick: Game.time, roomName};
                        return new RoomPosition(x, y, roomName);
                    }
                }
            }
        }
        stagingCache[selfId] = {none: true, tick: Game.time, roomName};
        return null;
    }

    // Leader on the dest-facing corner: 0 NW / 1 SE / 2 NE / 3 SW.
    destExitOrients(dir) {
        if (dir === TOP) return [0, 2];
        if (dir === RIGHT) return [1, 2];
        if (dir === BOTTOM) return [1, 3];
        if (dir === LEFT) return [0, 3];
        return [];
    }

    destLandingWalkable(dest, dir, x, y) {
        if (!dest) return false;
        let dx = x;
        let dy = y;
        if (dir === RIGHT) dx = 0;
        else if (dir === LEFT) dx = 49;
        else if (dir === TOP) dy = 49;
        else dy = 0;
        if (dx < 0 || dx > 49 || dy < 0 || dy > 49) return false;
        return this.destTileWalkable(dest, dx, dy, true);
    }

    destTileWalkable(dest, x, y, ignoreCreep) {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        const terrain = Game.map.getRoomTerrain(dest);
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
        const destRoom = Game.rooms[dest];
        if (destRoom && new RoomPosition(x, y, dest).checkForImpassible(false, ignoreCreep)) return false;
        return true;
    }

    destFrontOpenCount(dest, dir, lx, ly, orientation) {
        const landings = this.destFrontLandings(dest, dir, lx, ly, orientation);
        let n = 0;
        for (let i = 0; i < landings.length; i++) {
            if (this.destTileWalkable(dest, landings[i].x, landings[i].y, true)) n++;
        }
        return n;
    }

    // Dest-facing pad. Quads: inland 2×2 so the next formation step crosses.
    // On-exit pads teleport at tick end and cannot host a 2×2. Duos: a single
    // dest-facing tile whose dest landing is open (1×1).
    findExitStaging(creep, dest, claimedByOther, tileClear) {
        const dir = creep.room.findExitTo(dest);
        if (!(dir > 0)) return null;
        const tiles = creep.room.find(dir);
        if (!tiles.length) return null;
        const squadSize = (creep.memory.squadMembers || []).length + 1;
        const orients = this.isQuad(creep) ? this.destExitOrients(dir) : [0];
        if (!orients.length) return null;

        let best = null;
        let bestScore = Infinity;

        if (this.snakesFormation(creep) || creep.memory.quadSnake) {
            for (let i = 0; i < tiles.length; i++) {
                const lx = tiles[i].x;
                const ly = tiles[i].y;
                if (lx < 0 || lx > 49 || ly < 0 || ly > 49) continue;
                if (claimedByOther(lx, ly) || !tileClear(lx, ly, true)) continue;
                const open = this.destLandingWalkable(dest, dir, lx, ly);
                const towerDmg = this.exitPadTowerDmg(dest, dir, lx, ly, 0);
                const score = (open ? 0 : 10000) + towerDmg * 10 + creep.pos.getRangeTo(lx, ly);
                if (score >= bestScore) continue;
                bestScore = score;
                best = {x: lx, y: ly, orientation: 0};
            }
            return best;
        }

        const inward = dir === RIGHT ? {dx: -1, dy: 0} : dir === LEFT ? {dx: 1, dy: 0}
            : dir === TOP ? {dx: 0, dy: 1} : {dx: 0, dy: -1};

        const consider = (lx, ly, candidate, offExit) => {
            if (lx < 0 || lx > 49 || ly < 0 || ly > 49) return;
            if (claimedByOther(lx, ly) || !tileClear(lx, ly, true)) return;
            const offsets = QUAD_OFFSETS[candidate];
            if (!offsets || !offsets.every(({dx, dy}) => tileClear(lx + dx, ly + dy, true))) return;
            const leaderOpen = this.destLandingWalkable(dest, dir, lx, ly);
            const width = this.destFrontOpenCount(dest, dir, lx, ly, candidate);
            const towerDmg = this.exitPadTowerDmg(dest, dir, lx, ly, candidate);
            const d = creep.pos.getRangeTo(lx, ly);
            // Prefer 2-wide dest landing, then a 1-wide hole the leader can
            // snake, then lower tower dump, then on-exit over one-tile-inward.
            const openScore = (leaderOpen && width >= 2) ? 0 : (leaderOpen && width >= 1) ? 50000 : 100000;
            // On-exit pad teleports at tick end. Prefer one tile inland.
            const score = openScore + towerDmg * 10 + d + (offExit ? 0 : 400);
            if (score >= bestScore) return;
            bestScore = score;
            best = {x: lx, y: ly, orientation: candidate};
        };

        for (let i = 0; i < tiles.length; i++) {
            const lx = tiles[i].x;
            const ly = tiles[i].y;
            for (let o = 0; o < orients.length; o++) {
                consider(lx + inward.dx, ly + inward.dy, orients[o], true);
            }
        }
        return best;
    }

    /* ====================== COMBAT HELPERS ====================== */

    // Staging pad we formed on, so a safe-mode pullback has a tile to hold.
    rememberSetup(creep) {
        const misc = creep.memory && creep.memory.misc;
        if (!misc) return;
        const staging = misc.stagingRoom;
        if (!staging || !creep.room || creep.room.name !== staging) return;
        if (misc.setupPos && misc.setupPos.roomName === staging) return;
        let pad = null;
        try {
            pad = this.findStaging(creep);
        } catch (e) {
            pad = null;
        }
        if (pad) misc.setupPos = {x: pad.x, y: pad.y, roomName: pad.roomName};
        else misc.setupPos = {x: creep.pos.x, y: creep.pos.y, roomName: staging};
    }

    goSetupPad(creep) {
        this.rememberSetup(creep);
        const setup = creep.memory.misc && creep.memory.misc.setupPos;
        if (setup && setup.roomName) {
            if (creep.room.name === setup.roomName && creep.pos.x === setup.x && creep.pos.y === setup.y) {
                creep._siegeIdle = 'safeHold';
                return true;
            }
            if (!creep.memory.misc) creep.memory.misc = {};
            creep.memory.misc.stagingRoom = setup.roomName;
            this.writeSquadIntent(creep, 'retreat');
            return true;
        }
        this.writeSquadIntent(creep, 'retreat');
        return true;
    }

    // Committed quad. Safe mode in the destination (live controller or cached
    // intel) pulls the squad to the setup pad until siegePick allows T3 in.
    quadSafeHold(creep) {
        const mem = creep && creep.memory;
        if (!mem) return false;
        const op = mem.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return false;
        let leader = creep;
        if (mem.groupLeader && !mem.leader && typeof Game !== 'undefined' && Game.getObjectById) {
            const found = Game.getObjectById(mem.groupLeader);
            if (found) leader = found;
        }
        const count = ((leader.memory && leader.memory.squadMembers) || []).length + 1;
        if (count < 4) return false;
        const sealed = leader.memory && (leader.memory.initialFormUp || (leader.memory.misc && leader.memory.misc.sealed));
        if (!sealed) return false;
        const dest = mem.destination || (leader.memory && leader.memory.destination);
        if (!dest) return false;
        const intel = typeof INTEL !== 'undefined' ? INTEL[dest] : null;
        const inRoom = !!(creep.room && creep.room.name === dest);
        const live = (inRoom && creep.room.controller && creep.room.controller.safeMode) || 0;
        const misc = (leader.memory && leader.memory.misc) || {};
        const now = Game.time;
        const cached = !!(intel && intel.safemode > now);
        const remembered = misc.safeUntil > now;
        let atDoor = false;
        if (!inRoom && (live || cached || remembered)) {
            if (misc.stagingRoom && creep.room && creep.room.name === misc.stagingRoom) atDoor = true;
            else if (this.onDestFacingExit(creep, dest)) atDoor = true;
        }
        let order = null;
        try {
            order = require('siegePick').safeHoldOrder({
                quad: true,
                inRoom: inRoom,
                atDoor: atDoor,
                live: live,
                intel: intel,
                now: now,
                holding: !!misc.safeHold,
                safeUntil: misc.safeUntil || 0,
                setupPos: misc.setupPos || null,
            });
        } catch (e) {
            return false;
        }
        if (!leader.memory.misc) leader.memory.misc = {};
        if (!order.hold) {
            if (leader.memory.misc.safeHold) leader.memory.misc.safeHold = undefined;
            return false;
        }
        leader.memory.misc.safeHold = 1;
        if (order.until > (leader.memory.misc.safeUntil || 0)) leader.memory.misc.safeUntil = order.until;
        return true;
    }

    waveFullT3(creep) {
        if (creep._t3Tick === Game.time) return creep._t3;
        let ok = false;
        try {
            const shape = require('siegeSquad');
            const wave = this.squadForWave(creep);
            const bodies = [];
            for (let i = 0; i < wave.length; i++) {
                if (wave[i] && wave[i].body) bodies.push(wave[i].body);
            }
            ok = shape.fullT3Breach(shape.bodyTiers(bodies));
        } catch (e) {
            ok = false;
        }
        creep._t3 = ok;
        creep._t3Tick = Game.time;
        return ok;
    }

    // Spawn ramparts stay closed unless this wave is a matched T3 breach.
    mayChip(creep, structure) {
        if (!structure) return true;
        const type = structure.structureType;
        const rampart = typeof STRUCTURE_RAMPART !== 'undefined' ? STRUCTURE_RAMPART : 'rampart';
        const spawn = typeof STRUCTURE_SPAWN !== 'undefined' ? STRUCTURE_SPAWN : 'spawn';
        if (type !== rampart && type !== spawn && type !== 'rampart' && type !== 'spawn') return true;
        // Unboosted low-tower must chip dest spawn and ramparts. The poke/T3
        // gate below treats a non-T3 wave as poke (`!tiers`) and would skip
        // the spawn, which is the 0-def dealt=0 stall once ramparts are gone.
        if (this.lowTowerWave(creep)) return true;
        const id = structure.id || ((structure.pos && structure.pos.x) + ',' + (structure.pos && structure.pos.y));
        if (!creep._chip || creep._chip.tick !== Game.time) creep._chip = {tick: Game.time, map: Object.create(null)};
        if (creep._chip.map[id] != null) return creep._chip.map[id];
        let list = null;
        if (structure.pos && typeof structure.pos.lookFor === 'function') {
            try {
                list = structure.pos.lookFor(typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structure');
            } catch (e) {
                list = null;
            }
        }
        if (!list) list = [structure];
        let ok = true;
        try {
            const shape = require('siegeSquad');
            const poke = !!(creep.memory && creep.memory.misc && creep.memory.misc.poke);
            const tiers = (!poke && this.waveFullT3(creep)) ? {move: 3, heal: 3, weapon: 3} : null;
            ok = shape.mayBreachTile(list, tiers, !tiers);
        } catch (e) {
            ok = true;
        }
        creep._chip.map[id] = ok;
        return ok;
    }

    firstWaveTierBlocked(creep) {
        if (this.lowTowerWave(creep)) return false;
        const dest = creep.memory && creep.memory.destination;
        const op = creep.memory && creep.memory.operation;
        if ((op !== 'roomDenial' && op !== 'stronghold') || !dest) return false;
        const opMem = typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
        if (opMem && (opMem.waves || 0) > 0) return false;
        const intel = typeof INTEL !== 'undefined' ? INTEL[dest] : null;
        const wave = this.squadForWave(creep);
        const bodies = [];
        for (let i = 0; i < wave.length; i++) {
            if (wave[i] && wave[i].body) bodies.push(wave[i].body);
        }
        let shape = null;
        try {
            shape = require('siegeSquad');
        } catch (e) {
            return false;
        }
        const td = intel && intel.towerData;
        let dump = 0;
        try {
            dump = require('siegeTile').healTarget(dest) || 0;
        } catch (e) {
            dump = 0;
        }
        if (!(dump > 0)) {
            try {
                dump = require('bodySiegeBoosts').closeTowerDump(intel);
            } catch (e2) {
                dump = ((intel && intel.towers) || 0) * 600;
            }
        }
        let foeBoost = false;
        try {
            foeBoost = require('playerIntel').knownBooster(intel && intel.owner);
        } catch (e) { /* unboosted foe */
        }
        return !shape.firstLaunchOk({
            waves: opMem && opMem.waves,
            towers: intel && intel.towers,
            boosted: !!((td && (td.operated || (td.operateMult > 1))) || (intel && intel.boostedDefense) || foeBoost),
            dump: dump,
            tiers: shape.bodyTiers(bodies),
        });
    }

    isMeleeLoadout(creep) {
        const load = creep && creep.memory && creep.memory.misc && creep.memory.misc.loadout;
        return load === 'melee' || load === 'dismantle';
    }

    stepSiegePlan(creep) {
        if (typeof Memory !== 'undefined' && Memory._siegeOldTank) return false;
        const dest = creep.memory && creep.memory.destination;
        if (!dest || creep.room.name !== dest) return false;
        let tile = null;
        try {
            tile = require('siegeTile').remember(dest, creep._siegeHps || 0);
        } catch (e) {
            return false;
        }
        if (!tile) return false;
        const hps = creep._siegeHps || tile.hps || 0;
        const margin = tile.margin > 0 ? tile.margin : 0.8;
        const squad = this.squadForWave(creep);
        const modeled = this.modeledTowers(creep, squad);
        let incoming = null;
        if (modeled) {
            let worst = 0;
            for (let i = 0; i < squad.length; i++) {
                if (modeled[i] == null || !squad[i] || !squad[i].pos) continue;
                const sum = modeled[i] + this.forecastCreepDamage(creep, squad[i].pos);
                if (sum > worst) worst = sum;
            }
            incoming = worst;
        }
        if (incoming == null) incoming = this.liveTowerDumpAt(creep.pos, this.liveHostileTowers());
        const hot = hps > 0 && incoming > hps * margin;
        const dist = Math.max(Math.abs(creep.pos.x - tile.x), Math.abs(creep.pos.y - tile.y));
        const order = require('siegeTile').stepOrder(hot, dist);
        if (order === 'work') return false;
        if (order === 'back') return this.stepBackAlongRetreat(creep, tile);
        this.leaderTransit(new RoomPosition(tile.x, tile.y, dest), {range: 0});
        return true;
    }

    needsAdjacentHealer(creep) {
        if (!this.isMeleeLoadout(creep)) return false;
        const op = creep.memory && creep.memory.operation;
        return op === 'roomDenial' || op === 'stronghold';
    }

    weaponsBesideHealer(creep) {
        const wave = this.squadForWave(creep);
        const members = [];
        for (let i = 0; i < wave.length; i++) {
            const c = wave[i];
            if (!c || !c.body) continue;
            let weapon = false;
            let healer = false;
            const body = c.body;
            for (let p = 0; p < body.length; p++) {
                const type = body[p] && body[p].type;
                if (type === HEAL) healer = true;
                if (type === ATTACK || type === WORK) weapon = true;
            }
            const row = {x: c.pos && c.pos.x, y: c.pos && c.pos.y, spawning: !!c.spawning};
            if (healer && !weapon) row.healer = true;
            else if (weapon) row.weapon = true;
            members.push(row);
        }
        return require('siegeSquad').weaponsBesideHealer(members);
    }

    fireSquadCombat(creep) {
        const leader = this.quadLeader(creep) || creep;
        const sqPhase = leader.memory && leader.memory.sq && leader.memory.sq.phase;
        if (creep.memory && creep.memory.destination && creep.room && creep.room.name === creep.memory.destination
            && creep.memory.target && this.edgeDepth(creep.pos) >= 3
            && sqPhase === 'engage') {
            this.noteSquad(creep, 'engage', creep.memory.target);
        }
        this.fireRangedAction(creep);
        this.fireMeleeAction(creep);
    }

    fireMeleeAction(creep) {
        const canAttack = creep.hasActiveBodyparts(ATTACK);
        const canWork = creep.hasActiveBodyparts(WORK);
        if (!canAttack && !canWork) return;

        const swing = (target) => {
            if (!target || !target.pos || !creep.pos.isNearTo(target)) return false;
            if (!this.mayChip(creep, target)) return false;
            if (canAttack) {
                creep.attack(target);
                return true;
            }
            if (target.hits) {
                creep.dismantle(target);
                return true;
            }
            return false;
        };

        if (swing(Game.getObjectById(creep.memory.target))) return;
        if (canWork) {
            const goal = this.siegeGoal(creep);
            if (goal && !creep.pos.isNearTo(goal.pos || goal)) {
                if (swing(this.closestBarrierInRange(creep, 1, goal))) return;
            }
        }

        const creeps = creep.room.hostileCreeps || [];
        for (let i = 0; i < creeps.length; i++) {
            if (swing(creeps[i])) return;
        }
        const structs = creep.room.hostileStructures || [];
        for (let i = 0; i < structs.length; i++) {
            if (swing(structs[i])) return;
        }
    }

    fireRangedAction(creep) {
        if (!creep.hasActiveBodyparts(RANGED_ATTACK)) return;

        const focus = Game.getObjectById(creep.memory.target);
        const dest = creep.memory.destination;
        const focusHere = focus && focus.pos && creep.pos.getRangeTo(focus) <= 3
            && (focus.pos.roomName === creep.room.name || (dest && focus.pos.roomName === dest));

        const hostiles = this.room.hostileCreeps.concat(this.room.hostileStructures || []);
        if (dest && creep.room && creep.room.name === dest) {
            try {
                const spawn = require('squadEngine').destCombatTarget(creep.room);
                if (spawn && spawn.pos && hostiles.indexOf(spawn) < 0) hostiles.push(spawn);
            } catch (e) { /* dest spawn look must not skip the shot */ }
        }
        const inRange = [];
        for (const h of hostiles) {
            if (h instanceof Structure && (h.my || (h.owner && h.owner.username === MY_USERNAME))) continue;
            const r = creep.pos.getRangeTo(h);
            if (r <= 3) inRange.push({h, r});
        }
        // Breach walls are chosen via look, not hostileStructures. Still shoot.
        if (!inRange.length && !focusHere) return;

        // Mass cannot spare one tile. A spawn rampart stays up on a poke
        // or any wave that is not a matched T3 breach.
        let spawnNear = false;
        for (let i = 0; i < inRange.length; i++) {
            if (!this.mayChip(creep, inRange[i].h)) spawnNear = true;
        }
        if (focusHere && !this.mayChip(creep, focus)) spawnNear = true;
        if (spawnNear) {
            let shot = null;
            if (focusHere && this.mayChip(creep, focus)) shot = focus;
            else {
                for (let i = 0; i < inRange.length; i++) {
                    if (this.mayChip(creep, inRange[i].h)) {
                        shot = inRange[i].h;
                        break;
                    }
                }
            }
            if (shot) creep.rangedAttack(shot);
            return;
        }

        // rangedHeal and rangedAttack share the ranged-action intent slot — firing
        // both overwrites the heal. Close heal() is a separate slot and doesn't
        // conflict, so we only need to bail when healInRange queued rangedHeal.
        // A picked breach target still gets the shot — that's why we're parked.
        // A close pre-heal already spent heal(), so rangedAttack is still free.
        if (creep.hasActiveBodyparts(HEAL) && !creep.memory.quadWiden && !creep._closePreHeal
            && this.healInRangeWouldRangedHeal(creep)) return;

        // Expected mass-attack damage per RANGED_ATTACK part vs focused (10 per part if target in range)
        let expectedMass = 0;
        for (const {h, r} of inRange) {
            expectedMass += r <= 1 ? 10 : r === 2 ? 4 : 1;
        }
        // Splash hits allied players' creeps too. Never mass when one is in range.
        if (creep.alliedInMassRange()) expectedMass = 0;

        // Packed squads stay on the leader's pick. Mass only when that pick is
        // in the blob and mass beats a focused 10-per-part hit. Widening a wall
        // gap must be focused — mass finishes the closest tile and leaves a
        // 1-wide hole the 2×2 cannot step through.
        if (focusHere) {
            if (creep.memory.quadWiden) creep.rangedAttack(focus);
            else if (inRange.length >= 2 && expectedMass > 10) creep.rangedMassAttack();
            else creep.rangedAttack(focus);
            return;
        }

        if (inRange.length >= 2 && expectedMass > 10) {
            creep.rangedMassAttack();
        } else {
            creep.attackInRange();
        }
    }

    // Mirrors healInRange's selection (prototype.creepCombat.js) to detect when it
    // queued rangedHeal — which would be overwritten by a subsequent rangedAttack.
    // Keep in sync with healInRange if its logic changes.
    healInRangeWouldRangedHeal(creep) {
        let best = null;
        let bestRatio = Infinity;
        for (const c of this.room.creeps) {
            if (!c.my && (!c.owner || !FRIENDLIES.includes(c.owner.username))) continue;
            if (c.hits >= c.hitsMax) continue;
            if (creep.pos.getRangeTo(c) > 3) continue;
            const ratio = c.hits / c.hitsMax;
            if (ratio < bestRatio) {
                bestRatio = ratio;
                best = c;
            }
        }
        if (!best) return false;

        // healInRange heals self when self is the most wounded, or tied.
        // That is heal(), which does not share a slot with rangedAttack.
        const selfWounded = creep.hits < creep.hitsMax;
        const selfRatio = creep.hits / creep.hitsMax;
        if (selfWounded && selfRatio <= bestRatio) return false;

        // heal(best) close — also no conflict. Range 2–3 is rangedHeal.
        if (creep.pos.isNearTo(best)) return false;

        // Otherwise rangedHeal(best) — conflicts with rangedAttack.
        return true;
    }

    // The only writer of misc.intent, misc.pullback, and memory.retreating.
    writeSquadIntent(creep, intent) {
        if (!creep || !creep.memory) return;
        if (!creep.memory.misc) creep.memory.misc = {};
        const next = intent === 'retreat' || intent === 'pullback' ? intent : undefined;
        creep.memory.misc.intent = next;
        creep.memory.misc.pullback = undefined;
        creep.memory.retreating = next === 'retreat' ? true : undefined;
    }

    // True when a body is still inside tower focus, so a step can leave it.
    squadInTowerFire(creep, squad) {
        if (!creep || !creep.pos || !creep.room) return false;
        const towers = this.hostileTowersIn(creep.room);
        if (!towers.length) return false;
        const list = squad && squad.length ? squad : [creep];
        for (let i = 0; i < list.length; i++) {
            const member = list[i];
            if (!member || !member.pos || member.pos.roomName !== creep.pos.roomName) continue;
            for (let t = 0; t < towers.length; t++) {
                const tower = towers[t];
                if (!tower || !tower.pos) continue;
                const dx = member.pos.x > tower.pos.x ? member.pos.x - tower.pos.x : tower.pos.x - member.pos.x;
                const dy = member.pos.y > tower.pos.y ? member.pos.y - tower.pos.y : tower.pos.y - member.pos.y;
                if ((dx > dy ? dx : dy) < 20) return true;
            }
        }
        return false;
    }

    // True when this move must not be applied. Runs on the creep.move that
    // the dojo logs, including raw moves whose path is just "move".

    landingBlockedForStep(creep, dir, next, leader) {
        let shape = null;
        try { shape = require('siegeSquad'); } catch (e) { shape = null; }
        if (!shape || typeof shape.squadStepBlocked !== 'function' || !next || !creep.pos) return null;
        const sameRoom = next.roomName === creep.pos.roomName;
        let terrainBlocked = false;
        if (sameRoom && typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain) {
            try {
                const terrain = Game.map.getRoomTerrain(creep.pos.roomName);
                const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
                terrainBlocked = !!(terrain && (terrain.get(next.x, next.y) & wall));
            } catch (e) { terrainBlocked = false; }
        }
        let structure = null;
        let structureBlocked = false;
        let occupant = null;
        if (sameRoom && typeof next.lookFor === 'function') {
            try {
                const structs = next.lookFor(typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structure') || [];
                for (let i = 0; i < structs.length; i++) {
                    if (shape.stepStructureBlocked && shape.stepStructureBlocked(structs[i])) {
                        structure = structs[i];
                        structureBlocked = true;
                        break;
                    }
                }
            } catch (e) { /* lookFor optional */ }
            try {
                const creeps = next.lookFor(typeof LOOK_CREEPS !== 'undefined' ? LOOK_CREEPS : 'creep') || [];
                for (let i = 0; i < creeps.length; i++) {
                    if (creeps[i] && creeps[i].id !== creep.id) { occupant = creeps[i]; break; }
                }
            } catch (e) { /* lookFor optional */ }
        }
        let occupantLeaving = false;
        if (occupant) {
            occupantLeaving = typeof Game !== 'undefined' && occupant._movedThisTick === Game.time;
            const issuer = creep._moveIssuer || '';
            const leaderId = leader && leader.id;
            const om = occupant.memory || {};
            const isSquad = !!((leaderId && occupant.id && leader && leader.memory && leader.memory.squadMembers
                && leader.memory.squadMembers.indexOf(occupant.id) >= 0)
                || (leaderId && om.groupLeader === leaderId)
                || (creep.memory && creep.memory.groupLeader && om.groupLeader === creep.memory.groupLeader));
            if (isSquad && (issuer === 'rotate' || issuer === 'slip')) {
                occupant = null;
            } else if (isSquad && !occupantLeaving) {
                const heldRecently = typeof Game !== 'undefined' && occupant._stepHeldTick != null
                    && occupant._stepHeldTick >= Game.time - 1;
                if (!heldRecently && issuer !== 'catchup' && issuer !== 'file' && issuer !== 'pack' && issuer !== 'cross') {
                    occupant = null;
                }
            }
        }
        return shape.squadStepBlocked({
            dir: dir,
            terrainBlocked: terrainBlocked,
            structureBlocked: structureBlocked,
            structure: structure,
            occupant: occupant,
            occupantLeaving: occupantLeaving,
            swap: false,
        });
    }

    attackStepBlocker(creep, structure) {
        if (!creep || !structure || !structure.pos || structure.my) return false;
        try {
            const owner = structure.owner && structure.owner.username;
            if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES && FRIENDLIES.indexOf(owner) >= 0) return false;
            if (owner && typeof MY_USERNAME !== 'undefined' && owner === MY_USERNAME) return false;
        } catch (e) { /* owner check is optional */ }
        if (typeof Game !== 'undefined' && creep._blockerAttackTick === Game.time) return false;
        let rc = null;
        try {
            const attackPart = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
            const workPart = typeof WORK !== 'undefined' ? WORK : 'work';
            if (typeof creep.hasActiveBodyparts === 'function' && creep.hasActiveBodyparts(attackPart) && typeof creep.attack === 'function') {
                rc = creep.attack(structure);
            } else if (typeof creep.hasActiveBodyparts === 'function' && creep.hasActiveBodyparts(workPart) && typeof creep.dismantle === 'function') {
                rc = creep.dismantle(structure);
            } else {
                return false;
            }
        } catch (e) {
            return false;
        }
        if (typeof Game !== 'undefined') creep._blockerAttackTick = Game.time;
        return rc === 0 || rc === (typeof OK !== 'undefined' ? OK : 0);
    }

    refuseSquadMove(creep, dir) {
        if (!creep || !creep.pos || typeof dir !== 'number' || dir < 1 || dir > 8) return false;
        const leader = creep.memory && creep.memory.leader ? creep
            : (creep.memory && creep.memory.groupLeader && typeof Game !== 'undefined' && Game.getObjectById
                ? (Game.getObjectById(creep.memory.groupLeader) || creep) : creep);
        const book = (leader && leader.memory && leader.memory.misc) || (creep.memory && creep.memory.misc) || {};
        const intent = book.intent;
        const dest = (leader.memory && leader.memory.destination) || creep.memory.destination;
        const next = posAfterMove(creep.pos, dir);
        if (intent === 'pullback' && creep.pos.roomName === dest) {
            // Any issuer. The exit ring is 0, 1, 48, and 49.
            if (!next || next.roomName !== dest || next.x <= 1 || next.y <= 1 || next.x >= 48 || next.y >= 48) {
                if (typeof Game !== 'undefined') creep._stepHeldTick = Game.time;
                return true;
            }
        }
        const blockedInfo = this.lowTowerWave(creep) ? this.landingBlockedForStep(creep, dir, next, leader) : null;
        if (blockedInfo && blockedInfo.blocked) {
            if (typeof Game !== 'undefined') creep._stepHeldTick = Game.time;
            let chipped = false;
            if (blockedInfo.by === 'structure' && blockedInfo.structure) {
                chipped = this.attackStepBlocker(creep, blockedInfo.structure);
            }
            // Chipping the blocker is progress; a pure hold feeds the bounded
            // recovery clock in siegeLowTower.movementDecision.
            this.noteLowTowerStep(dest, chipped);
            return true;
        }
        const issuer = creep._moveIssuer || '';
        // File steps at a choke are different dirs on purpose (t6: 2 and 7).
        // Rotate and slip differ per body too. Rejecting them held the square.
        // The per-body landing check above already ran for every issuer,
        // including catchup: a step onto a wall, obstacle structure,
        // hostile rampart, or a creep that is not leaving is refused (and
        // the blocker attacked when it is a hostile structure) instead of
        // issuing a move the engine will drop. The shared-direction gate
        // below is the only part these issuers are exempt from.
        if (issuer === 'rotate' || issuer === 'slip' || issuer === 'file' || issuer === 'catchup') return false;
        const members = this.squadForWave(leader);
        if (!members || members.length !== 4) return false;
        const room = creep.pos.roomName;
        const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1][dir];
        const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1][dir];
        let minX = 49;
        let minY = 49;
        let maxX = 0;
        let maxY = 0;
        const seen = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            const body = members[i];
            if (!body || !body.pos || body.pos.roomName !== room) return false;
            if (body.pos.x <= 1 || body.pos.y <= 1 || body.pos.x >= 48 || body.pos.y >= 48) return false;
            const key = body.pos.x + ',' + body.pos.y;
            if (seen[key]) return false;
            seen[key] = 1;
            if (body.pos.x < minX) minX = body.pos.x;
            if (body.pos.y < minY) minY = body.pos.y;
            if (body.pos.x > maxX) maxX = body.pos.x;
            if (body.pos.y > maxY) maxY = body.pos.y;
        }
        if ((maxX - minX) !== 1 || (maxY - minY) !== 1) return false;
        if (!leader._sqGate || leader._sqGate.t !== Game.time) {
            let ok = true;
            let terrain = null;
            try { terrain = Game.map.getRoomTerrain(room); } catch (e) { terrain = null; }
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            const occupied = Object.create(null);
            for (let i = 0; i < members.length; i++) {
                const body = members[i];
                occupied[body.pos.x + ',' + body.pos.y] = body;
            }
            for (let i = 0; i < members.length; i++) {
                const body = members[i];
                // fatigue 0 means this body can move. A swamp landing's fatigue
                // shows up the tick after; a body that is already tired cannot land.
                if ((body.fatigue || 0) !== 0) ok = false;
                const nx = body.pos.x + dx;
                const ny = body.pos.y + dy;
                if (intent === 'pullback' && (nx <= 1 || ny <= 1 || nx >= 48 || ny >= 48)) ok = false;
                if (nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49) {
                    if (terrain && (terrain.get(nx, ny) & wall)) ok = false;
                    const occ = occupied[nx + ',' + ny];
                    // Same dir vacates that tile this tick. Any other occupant blocks.
                    if (occ && occ !== body && (occ.fatigue || 0) !== 0) ok = false;
                }
            }
            leader._sqGate = {t: Game.time, dir: dir, ok: ok};
        } else if (leader._sqGate.dir !== dir) {
            leader._sqGate.ok = false;
        }
        if (!leader._sqGate.ok && typeof Game !== 'undefined') creep._stepHeldTick = Game.time;
        return !leader._sqGate.ok;
    }

    assertSquadIntent(creep) {
        if (!creep || !creep.memory || typeof Memory === 'undefined' || Memory.dojoDebug !== true) return;
        const misc = creep.memory.misc || {};
        const sq = creep.memory.sq || {};
        const disagree = require('squadEngine').intentDisagrees(misc.intent, sq.phase, sq.why, misc.pullback);
        if (!disagree) return;
        this.raiseDojo(creep, 'intent-phase', {
            kind: 'intent',
            disagree: true,
            intent: misc.intent,
            phase: sq.phase,
            why: sq.why,
        }, (misc.intent || '') + ' ' + (sq.phase || '') + ' ' + (sq.why || ''));
    }

    shouldRetreat(creep, fullSquad) {
        // Low-tower transit is authoritative: a committed full quad travelling
        // to its stamped dest does not flip to pullback/retreat on a transient
        // forecast or cover re-read. Sustained failure is confirmed by the
        // op-level two-strike sweep in siegeLowTower and acted on by
        // retireOrphan, not by reversing the squad mid-transit.
        if (this.lowTowerTransit(creep)) {
            this.writeSquadIntent(creep, undefined);
            if (creep.memory.misc) {
                creep.memory.misc.pullCycle = undefined;
                creep.memory.misc.pullFrom = undefined;
                creep.memory.misc.mustStep = undefined;
                creep.memory.misc.retreatWhy = undefined;
                creep.memory.misc.siegeLeave = undefined;
            }
            return false;
        }
        // Continuous health + per-creep critical floor. The average alone hides
        // a dying member behind healthier squadmates; tracking both catches both
        // "the whole squad is bleeding" and "one creep is about to die" cases.
        let totalHits = 0, totalHitsMax = 0;
        let criticalMember = false;
        for (const c of fullSquad) {
            totalHits += c.hits;
            totalHitsMax += c.hitsMax;
            if (c.hits / c.hitsMax < RETREAT_CRITICAL_PER_CREEP) criticalMember = true;
        }
        const squadHealth = totalHitsMax ? totalHits / totalHitsMax : 1;

        // Trend window: mean of the last N samples. A negative delta against the
        // window mean means we've been losing ground over the window.
        const history = creep.memory.squadHealthHistory || [];
        history.push(squadHealth);
        while (history.length > RETREAT_TREND_WINDOW) history.shift();
        creep.memory.squadHealthHistory = history;
        const windowMean = history.reduce((a, b) => a + b, 0) / history.length;
        const trend = squadHealth - windowMean;
        const inDestNow = !!(creep.memory.destination && creep.room && creep.room.name === creep.memory.destination);
        if (!creep.memory.misc) creep.memory.misc = {};
        const misc = creep.memory.misc;
        const homeRecovered = squadHealth >= RETREAT_RECOVERY_THRESHOLD && !criticalMember;
        let incoming = this.incomingExceedsSurvival(creep, fullSquad);
        let damageOverHeal = this.incomingExceedsSurvival(creep, fullSquad, 0);
        // Low-tower in dest (transit already returned above): a committed
        // unboosted quad must not flip engage/pullback on a transient
        // live forecast or cover re-read. The commit snapshot is frozen
        // for movement (siegeLowTower.latchedCover), and a sustained
        // failure is confirmed only by siegeLowTower's two-strike sweep
        // and escalated via handoff to abort, after which retireOrphan
        // stops the wave. Suppressing the forecast for the whole
        // committed quad, not only when the snapshot happens to be
        // covered, keeps squadEngine in one phase instead of
        // oscillating across the exit on alternating live reads.
        // Remnants (<4): stay and chip when incoming (live towers with
        // energy + hostile creeps) does not beat heal. Overmatched
        // remnants still retreat via remnantHome.
        if (this.lowTowerWave(creep) && this.isSquadCommitted(creep)
            && fullSquad && fullSquad.length > 0 && fullSquad.length < 4) {
            if (!this.incomingExceedsSurvival(creep, fullSquad, 0)) {
                criticalMember = false;
            }
        }
        if (this.lowTowerWave(creep) && this.isSquadCommitted(creep)
            && fullSquad && fullSquad.length === 4) {
            // Same frozen cover snapshot the sweep escalates from
            // (siegeLowTower.latchedCover): a covered commit suppresses
            // transient live spikes so engage/pullback cannot oscillate
            // mid-transit, but an uncovered snapshot does not suppress a
            // real pullback/retreat decision. Missing intel reads covered
            // there, so a stale/missing read alone never flips intent.
            let covered = true;
            try {
                const ltOp = typeof Memory !== 'undefined' && Memory.targetRooms
                    ? Memory.targetRooms[creep.memory.destination] : null;
                covered = require('siegeLowTower').latchedCover(ltOp, creep.memory.destination);
            } catch (e) { covered = true; }
            if (covered) {
                incoming = false;
                // Live dump above heal still pullbacks. Freezing damageOverHeal
                // walked a 144-heal quad into a 600 dump, then flipped
                // retreat/enter after the 8-tick dwell (lowtower-1-def).
            }
        }
        const inFire = inDestNow && this.squadInTowerFire(creep, fullSquad);
        let lowest = 1;
        for (let i = 0; i < fullSquad.length; i++) {
            const body = fullSquad[i];
            if (!body || !(body.hitsMax > 0)) continue;
            const ratio = body.hits / body.hitsMax;
            if (ratio < lowest) lowest = ratio;
        }
        // Outside tower focus, 45% is enough to walk back in. Inside it, a
        // fully healed squad that can tank the current dump re-engages too.
        // Range alone used to keep intent=pullback after the hits had recovered.
        const healed = lowest >= RETREAT_RECOVERY_THRESHOLD && !criticalMember;
        const healed95 = lowest >= 0.95 && !criticalMember;
        const canTank = this.canTankLiveTowers(creep);
        const pullRecovered = (!inFire && lowest >= 0.45) || (healed && canTank);
        let towerDist = 99;
        const towers = this.hostileTowersIn(creep.room);
        for (let i = 0; i < fullSquad.length; i++) {
            const pos = fullSquad[i] && fullSquad[i].pos;
            if (!pos || pos.roomName !== creep.room.name) continue;
            for (let t = 0; t < towers.length; t++) {
                const tp = towers[t] && towers[t].pos;
                if (!tp) continue;
                const dx = pos.x > tp.x ? pos.x - tp.x : tp.x - pos.x;
                const dy = pos.y > tp.y ? pos.y - tp.y : tp.y - pos.y;
                const range = dx > dy ? dx : dy;
                if (range < towerDist) towerDist = range;
            }
        }
        // The step-away has to actually happen. Healed or able-to-tank does
        // not cancel the pullback on the tick it starts.
        const pulled = misc.intent === 'pullback' && misc.pullFrom != null && towerDist >= misc.pullFrom + 3;
        const holding = ((creep.memory.sq && creep.memory.sq.stall) || 0) >= 1;
        const holdTimeout = (misc.pullStill || 0) >= 4;
        const outOfRange = !inFire;
        // Live heal power, not the tank sample. That sample stays 0 when the
        // tower list is empty, which made a damaged retreat look unhealed.
        let healTick = 0;
        for (let i = 0; i < fullSquad.length; i++) {
            const body = fullSquad[i] && fullSquad[i].body;
            if (!body || typeof abilityPower !== 'function') continue;
            healTick += abilityPower(body).heal || 0;
        }
        const fightRange = misc.pullFrom != null ? misc.pullFrom : (towerDist < 20 ? towerDist : 5);
        let fightDps = 0;
        for (let t = 0; t < towers.length; t++) {
            const range = fightRange <= 5 ? 5 : fightRange;
            fightDps += range <= 5 ? 600 : range >= 20 ? 150 : (600 - (450 * (range - 5)) / 15);
        }
        const towerDps = Math.round(fightDps);
        const healCoversFight = fightDps > 0 && healTick >= fightDps;
        const prevHits = misc.hitMark == null ? totalHits : misc.hitMark;
        const prevHits2 = misc.hitMark2 == null ? totalHits : misc.hitMark2;
        misc.hitMark2 = misc.hitMark;
        misc.hitMark = totalHits;
        const recentDamage = totalHits < prevHits || totalHits < prevHits2;
        // Predicted damage on the tile they stand on, against live heal.
        // Hits that do not rise while that damage is still above heal are
        // another step away, not a stalled heal.
        let park = null;
        if (misc.intent === 'pullback' && inDestNow && creep.room) {
            const stamp = Game.time + ':' + Math.round(healTick);
            if (creep.room._parkStamp !== stamp) {
                const bodies = [];
                for (let i = 0; i < fullSquad.length; i++) {
                    const body = fullSquad[i];
                    const pos = body && body.pos;
                    if (!pos || pos.roomName !== creep.room.name) continue;
                    let part = 0;
                    if (body.body && typeof abilityPower === 'function') part = abilityPower(body.body).heal || 0;
                    bodies.push({x: pos.x, y: pos.y, room: pos.roomName, name: body.name, heal: part});
                }
                const tw = [];
                for (let t = 0; t < towers.length; t++) {
                    if (towers[t] && towers[t].pos) tw.push({x: towers[t].pos.x, y: towers[t].pos.y, mult: 1});
                }
                creep.room._parkStamp = stamp;
                creep.room._park = require('squadEngine').pullbackPark(bodies, null, tw, [], healTick);
            }
            park = creep.room._park;
        }
        const underHeal = !!(park && park.covered);
        const noSafe = !!(park && park.noSafe);
        if (misc.intent === 'pullback') {
            if (!underHeal) {
                misc.healStall = 0;
                misc.healSeen = totalHits;
            } else if (totalHits > (misc.healSeen || 0)) {
                misc.healSeen = totalHits;
                misc.healStall = 0;
            } else misc.healStall = (misc.healStall || 0) + 1;
        } else {
            misc.healStall = 0;
            misc.healSeen = totalHits;
        }
        const healStall = misc.intent === 'pullback' && underHeal && misc.healStall >= 8;
        if (inFire && trend < -0.01) misc.fireFall = (misc.fireFall || 0) + 1;
        else misc.fireFall = 0;
        if (inDestNow && inFire && lowest < 1) misc.hurtFire = (misc.hurtFire || 0) + 1;
        else misc.hurtFire = 0;
        if (!inFire && trend < -0.01) misc.fallOut = (misc.fallOut || 0) + 1;
        else misc.fallOut = 0;
        // Hits are down and the towers have been on them. A full-HP square
        // that is only side-slipping does not take this.
        const sustained = inDestNow && lowest < 1 && (misc.fireFall >= 3 || misc.hurtFire >= 5);
        const fallingOut = misc.intent === 'pullback' && !inFire && misc.fallOut >= 4;
        let doorRetreat = false;
        const staging = misc.stagingRoom || creep.memory.colony;
        if (staging && creep.room && creep.room.name !== staging && inDestNow) {
            const engine = require('squadEngine');
            const exit = engine.exitToward(creep.room.name, staging);
            const bodies = [];
            for (let i = 0; i < fullSquad.length; i++) {
                const pos = fullSquad[i] && fullSquad[i].pos;
                if (!pos || pos.roomName !== creep.room.name) continue;
                bodies.push({x: pos.x, y: pos.y});
            }
            doorRetreat = !!(exit && engine.doorBand(bodies, exit));
        }
        const underFire = inFire || towers.length > 0;
        // Sat on the park (position unchanged) and a critical body is still
        // falling. Walking out of tower focus is not this. That used to flip
        // intent after the exit step was already chosen.
        const leaving = require('squadEngine').squadTouchedExit(fullSquad, creep.memory.destination);
        // On the exit ring, or already split out of the room, this is a retreat
        // the same tick. Pullback must not still be the intent when the cross runs.
        // Predicted death: a critical body whose heal does not cover the dump.
        // Parking on the pullback tile is not this.
        const lethal = criticalMember && damageOverHeal && trend < -0.05;
        // After a pullback clears, stay engaged. Tower focus on the way back
        // in must not pull them out again the next tick.
        const REENGAGE_TICKS = 8;
        const committed = misc.reengageUntil && Game.time < misc.reengageUntil && lowest >= RETREAT_CRITICAL_PER_CREEP;
        let latch = true;
        if (misc.intent === 'retreat' || creep.memory.retreating || misc.siegeLeave) {
            if (inDestNow) misc.retreatOut = undefined;
            else if (!misc.retreatOut) misc.retreatOut = Game.time;
            const outAge = misc.retreatOut ? Game.time - misc.retreatOut : 0;
            latch = require('siegeSquad').retreatLatch(true, inDestNow, outAge, homeRecovered, !!misc.remnantHome);
            // A finished retreat stays in the safe room. Full HP alone does
            // not walk them back into the fight.
        }
        const phaseAge = misc.phaseSince != null ? Game.time - misc.phaseSince : require('squadEngine').PHASE_DWELL;
        const next = require('squadEngine').chooseIntent({
            prev: misc.phaseOrder,
            age: phaseAge,
            intent: misc.intent,
            siegeLeave: !!misc.siegeLeave,
            retreating: !!creep.memory.retreating,
            inDest: inDestNow,
            hurt: !!(criticalMember || squadHealth < 0.45 || (squadHealth < 0.7 && trend < -0.05) || recentDamage),
            forecast: !!incoming,
            recovered: pullRecovered,
            healed: healed,
            healed95: healed95,
            healStall: healStall,
            underHeal: underHeal,
            noSafe: noSafe,
            canTank: canTank,
            pulled: pulled,
            holding: holding,
            holdTimeout: holdTimeout,
            doorRetreat: doorRetreat,
            underFire: underFire,
            damageOverHeal: damageOverHeal,
            outOfRange: outOfRange,
            healCoversFight: healCoversFight,
            recentDamage: recentDamage,
            sustained: sustained,
            fallingOut: fallingOut,
            pullCycle: !!misc.pullCycle,
            // Already inside the combat room is not a reason to pull back again
            // once a body is on the exit or outside. That latch was s5 t8.
            kite: !!(inDestNow && inFire && !committed && !leaving),
            holdEngage: !!committed,
            critical: criticalMember,
            lethal: lethal,
            latch: latch,
            remnant: !!misc.remnantHome,
        });
        if (!next && misc.intent === 'retreat') misc.retreatOut = undefined;
        if (misc.intent === 'pullback' && !next) misc.reengageUntil = Game.time + REENGAGE_TICKS;
        if (next === 'pullback') {
            misc.pullCycle = 1;
            if (misc.pullFrom == null) misc.pullFrom = towerDist;
            misc.retreatWhy = undefined;
            // The tick pullback starts, and every tick hits are still falling,
            // takes a step. A covered tile does not hold until the trend is up.
            const entry = misc.intent !== 'pullback';
            misc.mustStep = (entry || !(trend > 0)) ? 1 : undefined;
        } else if (next === 'retreat' && (misc.intent === 'pullback' || misc.pullCycle)) {
            misc.pullCycle = undefined;
            misc.retreatWhy = 'hp=' + Math.round(lowest * 100) + '% dps=' + towerDps + ' heal=' + Math.round(healTick);
        } else {
            misc.pullFrom = undefined;
            misc.mustStep = undefined;
            if (next !== 'retreat') misc.retreatWhy = undefined;
        }
        const order = next || 'engage';
        if (order !== misc.phaseOrder) {
            misc.phaseOrder = order;
            misc.phaseSince = Game.time;
        }
        this.writeSquadIntent(creep, next);
        return !!next;
    }

    // Direction only. squadEngine issues the one engage step.
    engageKiteDir(creep) {
        if (!creep || !this.room || !this.room.hostileCreeps || this.isMeleeLoadout(creep)) return 0;
        const meleeThreats = this.room.hostileCreeps.filter(c => {
            if (!c.hasActiveBodyparts || !c.hasActiveBodyparts(ATTACK)) return false;
            const range = c.pos.getRangeTo(creep);
            if (range > 2) return false;
            if (range === 1) return true;
            return !c.hasActiveBodyparts(RANGED_ATTACK);
        });
        if (!meleeThreats.length) return 0;
        return this.sharedKiteDirection(creep, meleeThreats) || 0;
    }

    sharedKiteDirection(creep, meleeThreats) {
        const inland = inlandOffExit(creep.pos);
        if (inland) {
            const next = posAfterMove(creep.pos, inland);
            if (next && next.roomName === creep.pos.roomName && !onExitTile(next)
                && !(next.checkForImpassible && next.checkForImpassible(false, true))
                && !(next.checkForCreep && next.checkForCreep())) {
                let ontoMelee = false;
                for (let i = 0; i < meleeThreats.length; i++) {
                    if (next.isEqualTo(meleeThreats[i].pos)) {
                        ontoMelee = true;
                        break;
                    }
                }
                if (!ontoMelee) return inland;
            }
        }
        let avgDx = 0, avgDy = 0;
        for (const t of meleeThreats) {
            avgDx += t.pos.x - creep.pos.x;
            avgDy += t.pos.y - creep.pos.y;
        }
        const stepX = avgDx > 0 ? -1 : avgDx < 0 ? 1 : 0;
        const stepY = avgDy > 0 ? -1 : avgDy < 0 ? 1 : 0;
        if (stepX === 0 && stepY === 0) return 0;
        const tx = creep.pos.x + stepX;
        const ty = creep.pos.y + stepY;
        if (tx < 1 || tx > 48 || ty < 1 || ty > 48) return 0;
        if (creep.room.getTerrain().get(tx, ty) === TERRAIN_MASK_WALL) return 0;
        if (new RoomPosition(tx, ty, creep.room.name).checkForImpassible(false, true)) return 0;
        return creep.pos.getDirectionTo(tx, ty) || 0;
    }

    handleRefillTrip(creep, squad) {
        // Committed waves never walk home for top-ups; a replacement group
        // forms in the colony instead.
        if (this.isSquadCommitted(creep)) return false;
        if (this.room.hostileCreeps.length) return false;

        const targetSize = creep.memory.misc?.waitFor || 1;
        const currentSize = squad.length + 1;
        // Formed quad remnant of two keeps fighting as a duo. Hostile creeps
        // already skip this trip; walls/towers do not, so a 2-of-4 pair would
        // otherwise walk out of dest the moment the last defender died.
        let undermanned = currentSize < targetSize;
        if (undermanned && currentSize >= 2 && (creep.memory.initialFormUp
            || (creep.memory.destination && creep.room.name === creep.memory.destination))) {
            undermanned = false;
        }

        let minTTL = creep.ticksToLive || Infinity;
        for (const c of squad) {
            const t = c.ticksToLive || Infinity;
            if (t < minTTL) minTTL = t;
        }
        const lowTTL = minTTL < 600;

        if (!undermanned && !lowTTL) {
            if (creep.memory.needsMoreSquadMembers) creep.memory.needsMoreSquadMembers = undefined;
            return false;
        }

        // Boosted + full: do not walk home just to die. Short squads still pull back.
        if (!undermanned && creep.memory.hasBoosted) return false;

        if (undermanned) {
            creep.memory.needsMoreSquadMembers = true;
            if (creep.ensureDenialStaging) creep.ensureDenialStaging();
            const staging = creep.memory.misc && creep.memory.misc.stagingRoom;
            const dest = creep.memory.destination;
            if (dest && creep.room.name === dest) {
                if (staging && staging !== dest) {
                    this.leaderTransit(new RoomPosition(25, 25, staging), {range: 22});
                    return true;
                }
                creep.moveToRoomExit(staging || creep.memory.colony);
                return true;
            }
            if (staging && creep.room.name !== staging) {
                this.leaderTransit(new RoomPosition(25, 25, staging), {range: 22});
                return true;
            }
            if (staging && creep.room.name === staging) {
                if (lowTTL && creep.memory.initialFormUp) creep.memory.initialFormUp = undefined;
                creep.idleFor(5);
                return true;
            }
        }

        const colony = creep.memory.colony;
        if (!colony) return false;

        if (creep.room.name !== colony) {
            this.leaderTransit(new RoomPosition(25, 25, colony), {range: 22});
            return true;
        }

        if (lowTTL && creep.memory.initialFormUp) creep.memory.initialFormUp = undefined;
        if (this.squadRenewal(creep)) return true;
        creep.idleFor(5);
        return true;
    }

    // Raw tower damage this body should plan for. In the room, that is the
    // tile it is standing on. Still outside, it is the coldest 2×2 anchor
    // (the path the squad will take), or the intel close-dump with no vision.
    // Worst case on purpose: tower habits discount canTankLiveTowers, not a retreat.
    forecastTowerRaw(creep, member) {
        const dest = creep.memory && creep.memory.destination;
        if (!dest) return 0;
        const visible = Game.rooms[dest];
        if (member && member.pos && member.pos.roomName === dest && visible) {
            return this.liveTowerDumpAt(member.pos, this.hostileTowersIn(visible));
        }
        // Already in the room: only towers that can hit this tile. The coldest
        // anchor and the intel dump are for the approach, not an arrival.
        if (creep.room && creep.room.name === dest) return 0;
        if (visible) {
            const size = (creep.memory.squadMembers || []).length + 1;
            const coldest = minAttackTowerDamage(dest, creep.memory.squadOrientation || 0, size);
            if (coldest >= 0) return coldest;
        }
        const intel = (typeof INTEL !== 'undefined') ? INTEL[dest] : null;
        return getSiegeTowerDamage(intel);
    }

    hostileTowersIn(room) {
        const towers = (room && room.towers) || [];
        const out = [];
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            if (!t || !t.pos) continue;
            const o = t.safeOwnerName ? t.safeOwnerName() : (t.owner && t.owner.username);
            if (!o || FRIENDLIES.includes(o)) continue;
            if (t.store && t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST) out.push(t);
        }
        return out;
    }

    // Damage hostile creeps can actually land on one tile. In range, or a
    // melee that can step in next tick. A boosted attacker across the room,
    // or one whose step is a wall or a friendly rampart, adds nothing.
    forecastCreepDamage(creep, pos) {
        const at = pos || (creep && creep.pos);
        if (!at || at.x == null || typeof Game === 'undefined' || !Game.rooms) return 0;
        const roomName = at.roomName || (creep.pos && creep.pos.roomName);
        if (!roomName) return 0;
        const room = Game.rooms[roomName];
        const dest = creep.memory && creep.memory.destination;
        const threats = roomName === dest ? this.adjustedThreats(room) : hostileThreats(room);
        return creepDamageAt(at.x, at.y, roomName, threats, true, closeBlocked(room));
    }

    // Null keeps the raw tower dump. The array lines up with `bodies`.
    modeledTowers(creep, bodies) {
        const list = bodies || [];
        let key = '';
        for (let i = 0; i < list.length; i++) key += (list[i] && list[i].id) || ',';
        if (creep._dmTowerTick === Game.time && creep._dmTowerKey === key) return creep._dmTowers;
        let assigned = null;
        const dest = creep.memory && creep.memory.destination;
        try {
            if (dest) {
                const dm = require('defenderModel');
                const model = dm.forRoom(dest);
                if (dm.ready(model)) {
                    const room = Game.rooms[dest];
                    const live = room ? this.hostileTowersIn(room) : [];
                    const towers = [];
                    for (let t = 0; t < live.length; t++) {
                        towers.push({
                            x: live[t].pos.x,
                            y: live[t].pos.y,
                            mult: this.towerOperateMultiplier(live[t]),
                        });
                    }
                    const rows = [];
                    const index = [];
                    for (let i = 0; i < list.length; i++) {
                        const member = list[i];
                        if (!member || !member.pos || member.pos.roomName !== dest) continue;
                        let heal = 0;
                        const body = member.body || [];
                        for (let p = 0; p < body.length; p++) {
                            if (body[p] && body[p].hits > 0 && body[p].type === HEAL) heal++;
                        }
                        index.push(i);
                        rows.push({
                            id: member.id,
                            x: member.pos.x,
                            y: member.pos.y,
                            hits: member.hits,
                            hitsMax: member.hitsMax,
                            heal: heal,
                        });
                    }
                    const part = rows.length ? dm.assignDamage(model, rows, towers) : null;
                    if (part) {
                        assigned = [];
                        for (let i = 0; i < list.length; i++) assigned[i] = null;
                        for (let i = 0; i < index.length; i++) assigned[index[i]] = part[i];
                    }
                }
            }
        } catch (e) {
            assigned = null;
        }
        creep._dmTowerTick = Game.time;
        creep._dmTowerKey = key;
        creep._dmTowers = assigned;
        return assigned;
    }

    adjustedThreats(room) {
        const list = hostileThreats(room);
        const dest = this.creep.memory && this.creep.memory.destination;
        if (!room || !dest || room.name !== dest) return list;
        if (room._dmThreatTick === Game.time) return room._dmThreats || list;
        let out = list;
        try {
            const dm = require('defenderModel');
            const model = dm.forRoom(dest);
            if (dm.ready(model) && dm.scaleThreats) out = dm.scaleThreats(model, list) || list;
        } catch (e) { /* live body damage */
        }
        room._dmThreatTick = Game.time;
        room._dmThreats = out;
        return out;
    }

    // True when tower damage plus hostile creep damage, after boosted TOUGH
    // overflow, is more than the heal that can reach the focused body.
    // A 10% margin (squadSurvivesIncoming) retreats before the heal merely ties.
    incomingExceedsSurvival(creep, members, margin) {
        const squad = members && members.length ? members : [creep];
        const surviveKey = squad.length + ':' + (margin == null ? 'd' : margin);
        if (creep._surviveTick === Game.time && creep._surviveKey === surviveKey) return creep._survive;
        const present = [];
        for (let i = 0; i < squad.length; i++) if (squad[i]) present.push(squad[i]);
        const modeled = this.modeledTowers(creep, present);
        const raws = [];
        const bodies = [];
        for (let i = 0; i < present.length; i++) {
            const member = present[i];
            const tower = (modeled && modeled[i] != null) ? modeled[i] : this.forecastTowerRaw(creep, member);
            const at = member.pos || creep.pos;
            raws.push(tower + this.forecastCreepDamage(creep, at));
            bodies.push(member);
        }
        const dest = creep.memory && creep.memory.destination;
        const inDest = !!(dest && creep.room.name === dest);
        const entries = [];
        for (let i = 0; i < bodies.length; i++) {
            let heal = 0;
            for (let j = 0; j < bodies.length; j++) {
                const other = bodies[j];
                if (!other || !other.body || typeof abilityPower !== 'function') continue;
                const ap = abilityPower(other.body);
                if (!inDest || !bodies[i].pos || !other.pos || bodies[i].pos.roomName !== other.pos.roomName) {
                    heal += ap.heal || 0;
                    continue;
                }
                const range = i === j ? 0 : formationRange(bodies[i].pos, other.pos);
                if (range <= 1) heal += ap.heal || 0;
                else if (range <= 3) heal += ap.rangedHeal || 0;
            }
            entries.push({body: bodies[i].body, raw: raws[i], heal});
        }
        const exceeds = !squadSurvivesIncoming(entries, margin);
        creep._surviveTick = Game.time;
        creep._surviveKey = surviveKey;
        creep._survive = exceeds;
        return exceeds;
    }

    engagementForecast(creep, fullSquad) {
        const squad = fullSquad && fullSquad.length ? fullSquad : [creep];
        let ourDps = 0;
        for (let i = 0; i < squad.length; i++) {
            const body = squad[i] && squad[i].body;
            if (!body || typeof abilityPower !== 'function') continue;
            ourDps += abilityPower(body).attack || 0;
        }
        let theirDps = 0;
        for (let i = 0; i < squad.length; i++) {
            const at = (squad[i] && squad[i].pos) || creep.pos;
            const dmg = this.forecastCreepDamage(creep, at);
            if (dmg > theirDps) theirDps = dmg;
        }
        let theirHeal = 0;
        const seenRoom = Object.create(null);
        for (let i = 0; i < squad.length; i++) {
            const pos = squad[i] && squad[i].pos;
            if (!pos || seenRoom[pos.roomName]) continue;
            seenRoom[pos.roomName] = 1;
            const threats = hostileThreats(Game.rooms[pos.roomName]);
            for (let t = 0; t < threats.length; t++) {
                const threat = threats[t];
                if (!(threat.heal > 0)) continue;
                for (let s = 0; s < squad.length; s++) {
                    const at = squad[s] && squad[s].pos;
                    if (!at || at.roomName !== threat.roomName) continue;
                    const dx = at.x > threat.x ? at.x - threat.x : threat.x - at.x;
                    const dy = at.y > threat.y ? at.y - threat.y : threat.y - at.y;
                    if ((dx > dy ? dx : dy) <= 3) {
                        theirHeal += threat.heal;
                        break;
                    }
                }
            }
        }
        const survive = !this.incomingExceedsSurvival(creep, squad);
        const netOurDps = Math.max(ourDps - theirHeal, 0);
        const netIncoming = survive ? 0 : theirDps;
        const winnable = survive && netOurDps > 0;
        return {
            winnable,
            survive,
            netOurDps,
            netIncoming,
            ttkThem: netOurDps > 0 ? 1 : Infinity,
            ttkUs: survive ? Infinity : 0
        };
    }

    // In dest with nothing to shoot: same release a solo uses. A live fight
    // stays on squad movement, but a short squad that cannot win asks for more.
    releaseBorderPatrol(creep, fullSquad) {
        if (creep.memory.operation !== 'borderPatrol') return false;
        const dest = creep.memory.destination;
        const home = creep.memory.colony;
        // Home is not a target. Transit to 25,25 parked the squad on the hub.
        if (!dest || dest === home || (home && creep.room.name === home && !patrolDestHot(dest))) {
            if (dest && dest !== home) {
                creep.memory.destination = undefined;
                creep.memory.patrolEdge = undefined;
                creep.memory.standingGuard = undefined;
            }
            creep.borderPatrol();
            return true;
        }
        if (creep.room.name !== dest) return false;
        const hostiles = creep.room.hostileCreeps && creep.room.hostileCreeps.length;
        const structures = creep.room.hostileStructures && creep.room.hostileStructures.length;
        if (hostiles || structures) {
            const members = creep.memory.squadMembers;
            if (!members || members.length < 3) {
                const forecast = this.engagementForecast(creep, fullSquad);
                creep.memory.needsMoreSquadMembers = (forecast && !forecast.winnable) ? true : undefined;
            }
            return false;
        }
        creep.borderPatrol();
        return true;
    }

    /* ====================== OPERATION DISPATCH ====================== */

    operationManagement() {
        switch (this.creep.memory.operation) {
            case 'borderPatrol':
                this.creep.borderPatrol();
                break;
            case 'guard':
            case 'reactor':
            case 'rebuild':
                this.creep.guardRoom();
                break;
            case 'stronghold':
                this.creep.strongholdAttack();
                break;
            case 'roomDenial':
                this.creep.denyRoom();
                break;
            case 'harass':
                this.creep.harass();
                break;
            case 'remoteDenial':
                this.creep.remoteDenial();
                break;
        }
    }

    // Staging neighbor until staged. Packed quads path every room as a 2×2;
    // duos/unpacked still walk the dest-facing pad so they do not hop 1-at-a-time.
    transitToOpTarget(creep) {
        if (creep.ensureDenialStaging) creep.ensureDenialStaging();
        this.rememberSetup(creep);
        const dest = creep.memory.destination;
        if (!dest) return false;
        const staging = creep.memory.misc && creep.memory.misc.stagingRoom;
        const destAdjacent = !!exitDirectionTo(creep.room.name, dest);
        // Dest-adjacent on the wrong face: walk around dest to the scored
        // staging, including from dest-facing tiles (pathfinder avoids dest).
        if (staging && staging !== dest && destAdjacent && creep.room.name !== staging) {
            return this.leaderTransit(new RoomPosition(25, 25, staging), {range: 22});
        }
        // Packed quad: go to the scored staging first. Pathing dest (25,25)
        // from origin takes the closest neighbor — the hot face on RCL8.
        if (this.isQuad(creep) && dest !== creep.room.name && !creep.memory.quadSnake) {
            const together = this.isFormationPacked(this.getSquad().concat(creep), creep);
            if (together && this.quadPresentForEntry(creep)) {
                const target = (staging && staging !== dest && !creep.memory.misc.staged
                    && creep.room.name !== staging) ? staging : dest;
                return this.leaderTransit(new RoomPosition(25, 25, target), {range: 22});
            }
        }
        if (staging && staging !== dest && creep.room.name === staging) {
            if (this.onDestFacingExit(creep, dest)) {
                if (this.stepFormationIntoDest(creep)) return true;
                return true;
            }
            const pad = this.findStaging(creep);
            if (pad) return this.leaderTransit(pad, {range: 0});
            return this.leaderTransit(new RoomPosition(25, 25, dest), {range: 22});
        }
        // Dest-adjacent is already the neighbor — pathing to a different
        // staging room is the exit-stuck walk around dest.
        const transitTarget = (!destAdjacent && staging && !creep.memory.misc.staged) ? staging : dest;
        const destDir = exitDirectionTo(creep.room.name, transitTarget);
        if (transitTarget === dest && destDir && creep.room.name !== dest) {
            if (this.onDestFacingExit(creep, dest)) {
                if (this.stepFormationIntoDest(creep)) return true;
                return true;
            }
            const pad = this.findStaging(creep);
            if (pad) return this.leaderTransit(pad, {range: 0});
            return true;
        }
        return this.leaderTransit(new RoomPosition(25, 25, transitTarget), {range: 22});
    }

    destinationManagement() {
        if (this.room.name !== this.creep.memory.destination) {
            return this.transitToOpTarget(this.creep);
        }

        const squad = this.getSquad();
        const isReady = this.squadReadyToFight(this.creep, squad);

        if (isReady) {
            if (this.isQuad(this.creep)) return this.leadPackedQuad(this.creep);
            if (this.creep.handleMilitaryCreep()) return;
            if (this.creep.findDefensivePosition()) this.creep.idleFor(5);
        } else {
            if (this.squadSplitAcrossDest(this.creep) || this.squadOnDestExit(this.creep)) return;
            const viable = this.isCurrentPosViable(this.creep);
            if (this.isQuad(this.creep) && viable) return;
            if (this.holdAtExit(this.creep, squad)) return;
            if (!viable) {
                const staging = this.findStaging(this.creep);
                if (staging) this.creep.shibMove(staging, {range: 0, forceSolo: true});
            }
        }
    }
}

// Dojo debug / trace methods live in their own module to keep this file small.
Object.assign(RoleLongbowSquad.prototype, require('role.longbowSquad.dojo'));

profiler.registerClass(RoleLongbowSquad, 'longbowSquad');
module.exports = RoleLongbowSquad;
module.exports.contestOrphan = contestOrphan;
