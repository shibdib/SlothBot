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
const {isBumperCandidate, yieldOccupant} = require("pathTraffic");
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

const stagingCache = {}; // creepId → {x, y, tick, roomName}
// Last inland 2×2, heap only. The unpack tick reads the previous tick's square
// and steps back onto it. A global reset just falls through to the inland pad.
const quadAnchors = Object.create(null);
const inlandPads = Object.create(null);
const musterCache = {}; // roomName → {x, y, tick}
const formupAssignCache = {tick: 0, claimed: {}}; // leaderId → {creepId → "x,y,roomName"} this tick
const formupSlideCache = {tick: 0, byLeader: {}}; // leaderId → slide plan this tick
const destHopClaim = {tick: 0, claimed: {}}; // dest:x:y this tick so two bodies don't hop the same 1-wide tile
const STAGING_CACHE_TTL = 20;
const MUSTER_CACHE_TTL = 50;

// Survives the tick. Creep objects are new every tick, so a field on the
// creep cannot remember last tick's room.
const dbgTrack = Object.create(null);

function trackDbg(creep) {
    const id = (creep && (creep.id || creep.name)) || '';
    let rec = dbgTrack[id];
    if (!rec) rec = dbgTrack[id] = {intents: 0, sites: []};
    if (!creep || !creep.pos || typeof Game === 'undefined') return rec;
    const now = {x: creep.pos.x, y: creep.pos.y, room: creep.pos.roomName};
    if (rec.tick !== Game.time) {
        const shape = require('siegeSquad');
        rec.moved = shape.posChanged(rec.pos, now);
        rec.stuck = null;
        if (rec.hadMove && rec.lastRc === 0 && !(rec.lastFat > 0) && rec.pos && !shape.posChanged(rec.pos, now)) {
            if (rec.tileBlocked && !rec.swap) {
                rec.stuckStreak = (rec.stuckStreak || 0) + 1;
                rec.stuck = {tile: rec.tile || '', path: rec.path || '', via: rec.via || '', blocked: true, streak: rec.stuckStreak};
            } else if (!rec.swap) {
                rec.stuckStreak = (rec.stuckStreak || 0) + 1;
                if (rec.stuckStreak >= 3) {
                    rec.stuck = {tile: rec.tile || '', path: rec.path || '', via: rec.via || '', streak: rec.stuckStreak};
                }
            } else {
                rec.stuckStreak = 0;
            }
        } else if (shape.posChanged(rec.pos, now)) {
            rec.stuckStreak = 0;
        }
        rec.pos = now;
        rec.tick = Game.time;
        rec.intents = 0;
        rec.sites = [];
        rec.hadMove = false;
    }
    return rec;
}

function quadMoveCaller() {
    let stack = '';
    try { stack = (new Error()).stack || ''; } catch (e) { return 'move'; }
    const lines = stack.split('\n');
    const skip = {
        quadMoveCaller: 1, recordQuadMove: 1, armQuadTrace: 1, wrappedFunction: 1, Object: 1,
    };
    let fallback = 'move';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const named = line.match(/at\s+(?:[\w.$]+\.)?([A-Za-z_][A-Za-z0-9_]*)/);
        const name = named && named[1];
        if (!name || skip[name]) continue;
        if (line.indexOf('longbowSquad.js') !== -1 || line.indexOf('pathMove.js') !== -1
            || line.indexOf('pathSquad.js') !== -1) return name;
        if (fallback === 'move' && name !== 'move' && name !== 'moveTo'
            && name !== 'shibMove' && name !== 'shibSquadMovement'
            && name !== 'moveByPath' && name !== 'cancelOrder' && name !== 'pull') fallback = name;
    }
    return fallback;
}

function patrolDestHot(dest) {
    const intel = typeof INTEL !== 'undefined' && dest && INTEL[dest];
    if (!intel) return false;
    if (intel.threatLevel) return true;
    if (intel.invaderTTL && intel.invaderTTL > Game.time) return true;
    return !!(intel.lastInvaderSighting && intel.lastInvaderSighting + 200 > Game.time);
}

function formupClaims(leaderId) {
    if (formupAssignCache.tick !== Game.time) {
        formupAssignCache.tick = Game.time;
        formupAssignCache.claimed = {};
    }
    if (!formupAssignCache.claimed[leaderId]) formupAssignCache.claimed[leaderId] = {};
    return formupAssignCache.claimed[leaderId];
}

function formupSlideFor(leaderId) {
    if (formupSlideCache.tick !== Game.time) {
        formupSlideCache.tick = Game.time;
        formupSlideCache.byLeader = {};
    }
    return formupSlideCache.byLeader[leaderId];
}

function setFormupSlide(leaderId, slide) {
    if (formupSlideCache.tick !== Game.time) {
        formupSlideCache.tick = Game.time;
        formupSlideCache.byLeader = {};
    }
    formupSlideCache.byLeader[leaderId] = slide;
}

function claimDestLanding(dest, x, y) {
    if (destHopClaim.tick !== Game.time) {
        destHopClaim.tick = Game.time;
        destHopClaim.claimed = {};
    }
    const key = dest + ':' + x + ':' + y;
    if (destHopClaim.claimed[key]) return false;
    destHopClaim.claimed[key] = true;
    return true;
}

function formupKey(x, y, roomName) {
    return x + ',' + y + ',' + roomName;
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

// Top off unassembled bodies on an idle spawn. 25 below cap so a fresh 1500
// spawn does not walk back for a single tick. Assembled waves boost instead —
// this target is ~12 TTL per renew and cannot stay satisfied.
const FORMING_RENEW_TARGET = CREEP_LIFE_TIME - 25;

// After commit, wait this long for stragglers in the home room. Clock starts
// only when every live member is in the colony. Timeout still requires 3
// together so one body on the labs cannot hop dest alone.
const DEPART_GATHER_TICKS = 50;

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

    performRoleActions() {
        this.rememberSiegePos();
        // Last tick's freeze must not count again if this tick shoots or moves.
        this.creep._siegeIdle = undefined;
        if (this.creep.memory.idleMil) {
            idleMilitary.run(this.creep);
            return;
        }
        if (this.retireOrphan()) return;
        // An open claim is the whole tick. Muster, form-up, and a stall
        // used to run after tryToBoost and leave the creep on the pad.
        // One move per tick, and it is tryToBoost's. walkOpenClaim used to
        // run second and send the creep at the first unready lab.
        const formHome = (this.creep.memory.misc && this.creep.memory.misc.formColony) || this.creep.memory.colony;
        if (this.vacateBoostPad(this.creep)) {
            this.healSquad(this.creep);
            return;
        }
        if (!this.creep.spawning && (!formHome || this.creep.room.name === formHome) && this.shouldAttemptBoost()) {
            if (this.creep.reserveWaveBoosts) this.creep.reserveWaveBoosts();
            const boosting = this.creep.tryToBoost();
            if (boosting || this.creepBoostOpen(this.creep)) {
                this.healSquad(this.creep);
                return;
            }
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
            // Last intent wins. Gather and the 2×2 step already ran.
            this.homeExit(this.creep);
        } else {
            if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) this.syncQuadTrace(this.creep);
            this.handleSolo();
        }
        this.noteSiege(true);
        if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) this.noteDojoWatch(this.creep);
    }

    // First 100 ticks after commit: remember the move that actually stuck.
    syncQuadTrace(creep) {
        if (this.quadTraceOpen(creep)) this.armQuadTrace(creep);
        else this.disarmQuadTrace(creep);
    }

    quadTraceOpen(creep) {
        if (typeof Memory !== 'undefined' && Memory.dojoDebug === true && this.siegeTraceCreep(creep)) return true;
        return this.inQuadTraceWindow(creep);
    }

    armQuadTrace(creep) {
        if (!creep || creep._quadTraceOn === Game.time) return;
        if (!creep._quadMoveOrig) creep._quadMoveOrig = {};
        const role = this;
        const names = ['move', 'moveTo', 'moveByPath', 'shibMove', 'shibSquadMovement', 'cancelOrder', 'pull'];
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (typeof creep._quadMoveOrig[name] !== 'function') {
                if (typeof creep[name] !== 'function') continue;
                creep._quadMoveOrig[name] = creep[name];
            }
            const orig = creep._quadMoveOrig[name];
            creep[name] = function (target) {
                const direct = name === 'move' || name === 'moveTo' || name === 'moveByPath';
                const nested = !!(direct && this._moveDepth);
                const engine = !nested && (direct || name === 'shibMove' || name === 'shibSquadMovement');
                if (!direct) this._moveDepth = (this._moveDepth || 0) + 1;
                if (engine && this._movedThisTick === Game.time) {
                    if (!direct) this._moveDepth--;
                    role.recordQuadMove(this, name, target, typeof OK !== 'undefined' ? OK : 0, nested);
                    return direct ? (typeof OK !== 'undefined' ? OK : 0) : false;
                }
                if (engine) this._movedThisTick = Game.time;
                let rc;
                try {
                    rc = orig.apply(this, arguments);
                } catch (err) {
                    if (!direct) this._moveDepth--;
                    role.recordQuadMove(this, name, target, 'throw', nested);
                    throw err;
                }
                if (!direct) this._moveDepth--;
                role.recordQuadMove(this, name, target, rc, nested);
                return rc;
            };
        }
        creep._quadTraceOn = Game.time;
    }

    disarmQuadTrace(creep) {
        const saved = creep && creep._quadMoveOrig;
        if (!saved) return;
        for (const name in saved) {
            if (typeof saved[name] === 'function') creep[name] = saved[name];
        }
        creep._quadMoveOrig = undefined;
        creep._quadTraceOn = undefined;
    }

    recordQuadMove(creep, via, target, rc, nested) {
        if (!creep || typeof Memory === 'undefined' || typeof Game === 'undefined') return;
        const debug = Memory.dojoDebug === true;
        const sample = debug && this.noteMoveSample(creep);
        const tracing = this.inQuadTraceWindow(creep);
        if (!sample && !tracing) return;
        const pos = creep.pos;
        const aim = target && target.pos ? target.pos : target;
        const entry = {
            t: Game.time,
            name: creep.name || creep.id,
            path: creep._quadPath || quadMoveCaller(),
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
        }
        if (tracing) Memory._quadMoveTrace = require('siegeSquad').pushQuadTrace(Memory._quadMoveTrace, entry, 400);
        const rec = trackDbg(creep);
        entry.moved = !!rec.moved;
        creep._dbgMoved = !!rec.moved;
        rec.hadMove = true;
        rec.lastRc = rc === 0 ? 0 : rc;
        rec.lastFat = creep.fatigue || 0;
        rec.swap = this.tileHasCreep(entry.tile);
        rec.tileBlocked = this.tileBlocked(entry.tile);
        rec.tile = entry.tile || '';
        rec.path = entry.path;
        rec.via = via;
        const label = (entry.path || via) + ':' + via + (nested ? ' (inside)' : '');
        rec.sites.push(label);
        if (require('siegeSquad').engineIntent(via, nested)) {
            rec.intents = (rec.intents || 0) + 1;
            if (rec.intents > 1) {
                this.raiseDojo(creep, 'multi-move', {kind: 'multi', count: rec.intents}, rec.sites.join(' | '));
            }
        }
        if (sample && entry.dir && entry.tile && entry.tile.indexOf('wall') !== -1) {
            this.raiseDojo(creep, 'dir-wall', {kind: 'dir-wall', blocks: [{kind: 'wall'}]}, entry.tile);
        }
        if (!sample) return;
        let info = null;
        try { info = require('pathUtils').getShibMove(creep); } catch (e) { info = null; }
        const found = info && info._dbg;
        require('dojoDebug').dbg('move', {
            name: entry.name,
            path: entry.path,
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
            this.raiseDojo(creep, 'path-incomplete', {
                kind: 'path', incomplete: true, squadDest: true,
            }, creep.memory.destination);
        }
    }

    tileHasCreep(tile) {
        if (!tile) return false;
        const known = {
            plain: 1, swamp: 1, wall: 1, road: 1, container: 1, rampart: 1,
            spawn: 1, extension: 1, lab: 1, tower: 1, storage: 1, terminal: 1,
            link: 1, constructedWall: 1, observer: 1, nuker: 1, factory: 1, powerSpawn: 1,
        };
        const parts = String(tile).split(',');
        for (let i = 0; i < parts.length; i++) {
            if (parts[i] && !known[parts[i]]) return true;
        }
        return false;
    }

    // Squad creeps log every move while the flag is on. Others log a change,
    // or one stationary sample every 10 ticks.
    noteMoveSample(creep) {
        if (!creep || !creep.pos || typeof Game === 'undefined') return false;
        const rec = trackDbg(creep);
        creep._dbgMoved = !!rec.moved;
        if (rec.stuck) {
            this.raiseDojo(creep, 'move-stuck', {
                kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false,
                streak: rec.stuck.streak || 0, blocked: !!rec.stuck.blocked, creepBlock: false,
            }, (rec.stuck.path || '') + ' ' + (rec.stuck.via || '') + ' ' + (rec.stuck.tile || ''));
            rec.stuck = null;
        }
        if (creep.memory && creep.memory.role === 'longbowSquad') return true;
        const state = creep._dbgPhase || '';
        const stateChanged = creep._dbgLoggedState !== state;
        if (rec.moved || stateChanged || Game.time % 10 === 0) {
            creep._dbgLoggedState = state;
            return true;
        }
        return false;
    }

    tileBlocked(tile) {
        if (!tile) return false;
        const block = {
            wall: 1, spawn: 1, extension: 1, lab: 1, tower: 1, storage: 1, terminal: 1,
            link: 1, constructedWall: 1, observer: 1, nuker: 1, factory: 1, powerSpawn: 1,
        };
        const parts = String(tile).split(',');
        for (let i = 0; i < parts.length; i++) {
            if (block[parts[i]]) return true;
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

    tileAhead(creep, dir) {
        if (!creep || !creep.pos || !creep.room || !(dir >= 1 && dir <= 8)) return '';
        const next = posAfterMove(creep.pos, dir);
        if (!next) return 'exit';
        const parts = [];
        try {
            const terrain = creep.room.getTerrain && creep.room.getTerrain();
            const mask = terrain ? terrain.get(next.x, next.y) : 0;
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            const swamp = typeof TERRAIN_MASK_SWAMP !== 'undefined' ? TERRAIN_MASK_SWAMP : 2;
            if (mask & wall) parts.push('wall');
            else if (mask & swamp) parts.push('swamp');
            else parts.push('plain');
            if (creep.room.lookForAt) {
                const structs = creep.room.lookForAt(LOOK_STRUCTURES, next.x, next.y) || [];
                for (let i = 0; i < structs.length; i++) {
                    if (structs[i] && structs[i].structureType) parts.push(structs[i].structureType);
                }
                const bodies = creep.room.lookForAt(LOOK_CREEPS, next.x, next.y) || [];
                for (let i = 0; i < bodies.length; i++) {
                    if (bodies[i] && bodies[i].id !== creep.id && bodies[i].name) parts.push(bodies[i].name);
                }
            }
        } catch (e) { /* tile note must not change the move */ }
        return parts.join(',');
    }

    inQuadTraceWindow(creep) {
        if (!creep || !creep.memory || typeof Game === 'undefined' || !this.isSquadCommitted(creep)) return false;
        const wait = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (!(wait > 1)) return false;
        const leader = this.quadLeader(creep);
        const book = (leader && leader.memory) || creep.memory;
        if (!book.misc) book.misc = {};
        if (!book.misc.commitTick) book.misc.commitTick = Game.time;
        return Game.time - book.misc.commitTick < 100;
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

    // Home and door tiles every tick. Everywhere else, one tick in five.
    moveSample(creep) {
        return this.noteMoveSample(creep);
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

    noteDojoCombat(creep, retreat) {
        if (typeof Memory === 'undefined' || Memory.dojoDebug !== true || !creep || !creep.pos) return;
        const dest = creep.memory && creep.memory.destination;
        if (!dest || creep.pos.roomName !== dest) return;
        if (creep.memory.groupLeader && !creep.memory.leader && !retreat) return;
        let hits = 0;
        let max = 0;
        let dealt = 0;
        let taken = 0;
        let heal = 0;
        const towers = [];
        try {
            const wave = this.debugBodies(creep);
            const ids = Object.create(null);
            for (let i = 0; i < wave.length; i++) {
                const m = wave[i];
                if (!m) continue;
                hits += m.hits || 0;
                max += m.hitsMax || 0;
                if (m.id) ids[m.id] = 1;
            }
            const attack = typeof EVENT_ATTACK !== 'undefined' ? EVENT_ATTACK : 1;
            const healEv = typeof EVENT_HEAL !== 'undefined' ? EVENT_HEAL : 6;
            const events = creep.room && creep.room.getEventLog ? (creep.room.getEventLog() || []) : [];
            for (let i = 0; i < events.length; i++) {
                const ev = events[i];
                if (!ev) continue;
                const data = ev.data || {};
                if (ev.event === healEv && ids[data.targetId]) heal += data.amount || 0;
                if (ev.event === attack && ids[ev.objectId]) dealt += data.damage || data.amount || 0;
                if (ev.event === attack && ids[data.targetId]) taken += data.damage || data.amount || 0;
            }
            const structs = creep.room.hostileStructures || [];
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                if (s && (s.structureType === 'tower' || s.structureType === STRUCTURE_TOWER)) towers.push(s.id);
            }
        } catch (err) {
            require('dojoDebug').dbg('errors', {
                module: 'role.longbowSquad',
                message: err && (err.message || String(err)),
                stack: err && err.stack,
            });
        }
        require('dojoDebug').dbg('combat', {
            name: creep.name,
            squad: creep.id,
            target: creep.memory.target || null,
            dealt: dealt,
            taken: taken,
            heal: heal,
            towers: towers,
            retreat: !!retreat || !!creep.memory.retreating,
            hp: max ? Math.round(100 * hits / max) : 0,
        });
    }

    // Committed and every living body is in the home room: step toward the
    // shared exit after every other move this tick.
    homeExitDue(creep) {
        if (!creep || !creep.pos || creep.spawning || !this.isSquadCommitted(creep)) return false;
        if (!this.inHomeColony(creep)) return false;
        const dest = creep.memory && creep.memory.destination;
        if (!dest || creep.room.name === dest) return false;
        const members = this.squadForWave(creep);
        if (members.length < 4) return false;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || !m.room || m.room.name !== creep.room.name) return false;
        }
        return true;
    }

    // File fallback at home. The shared exit is the target, not the labs.
    homeFile(creep, leader) {
        if (!creep || !this.isSquadCommitted(creep)) return false;
        const dest = creep.memory && creep.memory.destination;
        if (dest && creep.room && creep.room.name === dest) return false;
        const book = leader && leader.memory;
        const misc = (book && book.misc) || (creep.memory && creep.memory.misc);
        return !!(misc && misc.fileLine);
    }

    // What would block a step onto this tile. A creep with no fatigue can still leave.
    stepBlocks(creep, next) {
        const blocks = [];
        if (!creep || !creep.room || !next) return blocks;
        try {
            const terrain = creep.room.getTerrain && creep.room.getTerrain();
            const mask = terrain ? terrain.get(next.x, next.y) : 0;
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            if (mask & wall) blocks.push({x: next.x, y: next.y, kind: 'wall'});
            if (!creep.room.lookForAt) return blocks;
            const structs = creep.room.lookForAt(LOOK_STRUCTURES, next.x, next.y) || [];
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                if (!s) continue;
                const kind = s.structureType;
                if (kind === 'road' || kind === 'container') continue;
                if ((kind === 'rampart') && (s.my || s.isPublic)) continue;
                blocks.push({x: next.x, y: next.y, kind: 'structure', name: kind});
            }
            const bodies = creep.room.lookForAt(LOOK_CREEPS, next.x, next.y) || [];
            for (let i = 0; i < bodies.length; i++) {
                const body = bodies[i];
                if (!body || body.id === creep.id) continue;
                blocks.push({
                    x: next.x, y: next.y, kind: 'creep', name: body.name,
                    moving: !(body.fatigue > 0),
                });
            }
        } catch (e) { /* a bad look must not change the move */ }
        return blocks;
    }

    tookSquadMove(creep) {
        return !!(creep && creep._movedThisTick === Game.time);
    }

    // First squad path to move this creep owns the tick. Later paths return.
    ownSquadMove(creep) {
        if (!creep || typeof Game === 'undefined') return true;
        if (creep._movedThisTick === Game.time) return false;
        creep._movedThisTick = Game.time;
        return true;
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

    noteDojoWatch(creep) {
        if (typeof Memory === 'undefined' || Memory.dojoDebug !== true || !creep || !creep.pos) return;
        if (creep.memory && creep.memory.groupLeader && !creep.memory.leader) return;
        const shape = require('siegeSquad');
        const rec = trackDbg(creep);
        if (rec.stuck) {
            this.raiseDojo(creep, 'move-stuck', {
                kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false,
                streak: rec.stuck.streak || 0, blocked: !!rec.stuck.blocked, creepBlock: false,
            }, (rec.stuck.path || '') + ' ' + (rec.stuck.tile || ''));
            rec.stuck = null;
        }
        const dest = creep.memory && creep.memory.destination;
        const committed = this.isSquadCommitted(creep);
        if (dest && Game.map && Game.map.getRoomLinearDistance) {
            const dist = Game.map.getRoomLinearDistance(creep.pos.roomName, dest);
            if (rec.destDist == null || dist < rec.destDist) {
                rec.destDist = dist;
                rec.progressTick = Game.time;
            }
            if (!rec.progressTick) rec.progressTick = Game.time;
            if (committed && creep.pos.roomName !== dest) {
                this.raiseDojo(creep, 'transit-stall', {
                    kind: 'transit', ticks: Game.time - rec.progressTick,
                }, dest);
            }
        }
        const bodies = this.debugBodies(creep);
        let moved = !!rec.moved;
        let farRooms = 0;
        let farTicks = 0;
        const leader = this.quadLeader(creep);
        for (let i = 0; i < bodies.length; i++) {
            const m = bodies[i];
            if (!m || !m.pos || !leader || !leader.pos || !Game.map) continue;
            const gap = Game.map.getRoomLinearDistance(m.pos.roomName, leader.pos.roomName);
            if (gap > farRooms) farRooms = gap;
        }
        if (farRooms > 1) {
            if (!rec.gapTick) rec.gapTick = Game.time;
            farTicks = Game.time - rec.gapTick;
        } else rec.gapTick = undefined;
        this.raiseDojo(creep, 'squad-gap', {kind: 'gap', rooms: farRooms, ticks: farTicks}, String(farRooms));
        if (moved) rec.stillTick = Game.time;
        else if (!rec.stillTick) rec.stillTick = Game.time;
        this.raiseDojo(creep, 'squad-still', {
            kind: 'still', committed: committed, ticks: Game.time - (rec.stillTick || Game.time),
        }, '');
        const phase = creep._dbgPhase || '';
        if (phase.indexOf('retreat') === 0 || phase.indexOf('enter') === 0) {
            if (rec.lastFlip !== phase) {
                rec.lastFlip = phase;
                if (!rec.flips) rec.flips = [];
                rec.flips.push(Game.time);
            }
        }
        const flips = rec.flips || [];
        const recent = [];
        for (let i = 0; i < flips.length; i++) {
            if (Game.time - flips[i] <= 50) recent.push(flips[i]);
        }
        rec.flips = recent;
        this.raiseDojo(creep, 'phase-flip', {kind: 'flip', transitions: recent.length}, phase);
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
        if (!(wait > 2)) return false;
        if (this.inHomeColony(creep)) return false;
        const dest = creep.memory && creep.memory.destination;
        if (dest && creep.room.name === dest) return false;
        const members = this.squadForWave(creep);
        let live = 0;
        for (let i = 0; i < members.length; i++) {
            if (members[i] && !members[i].spawning) live++;
        }
        if (!require('siegeSquad').survivorRecycle(live, false, false)) return false;
        this.noteSquad(creep, 'abort', 'remnant ' + live);
        const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
        if (home && creep.pos.roomName !== home) {
            creep.shibMove(new RoomPosition(25, 25, home), {range: 22, forceSolo: true});
        } else if (creep.recycleCreep) {
            this.noteBoostLoss(creep);
            creep.recycleCreep();
        }
        return true;
    }

    homeExit(creep) {
        if (this.tookSquadMove(creep)) return;
        if (!this.homeExitDue(creep)) return;
        // The door file owns the exit tiles. A second step here overwrote it.
        if (this.edgeDepth(creep.pos) <= 1) return;
        const tile = this.routeExitTile(creep);
        if (!tile || typeof creep.shibMove !== 'function') return;
        if (creep.pos.x === tile.x && creep.pos.y === tile.y && creep.pos.roomName === tile.roomName) return;
        creep._quadPath = 'homeExit';
        creep.shibMove(tile, {range: 0, forceSolo: true, ignoreCreeps: false});
        creep._quadPath = undefined;
        creep._movedThisTick = Game.time;
    }

    // Position only. Death reads it after the creep is gone. Not Memory.
    rememberSiegePos() {
        try {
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
        if (roomName === dest) this.noteDojoCombat(creep, false);
        if (roomName && colony && roomName !== colony && roomName !== dest) this.noteSquad(creep, 'transit', roomName);
        if (roomName === dest) this.noteSquad(creep, 'enter', dest);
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
        const waitFor = this.creep.memory.misc && this.creep.memory.misc.waitFor;
        if (!(waitFor > 1) && this.creep.fightFromRampart()) return true;
        this.creep.formSquad();
        if (this.creep.reserveWaveBoosts) this.creep.reserveWaveBoosts();
        if (this.shouldAttemptBoost() && this.creep.tryToBoost()) {
            // Solos stay in boost. Uncommitted waitFor still has to run
            // holdForWave so bind/commit/abort can fire while bodies sit at labs.
            if (!(waitFor > 1) || this.isSquadCommitted(this.creep)) return true;
        }
        // A finished body must not keep the only adjacent tile. The move is
        // this tick's intent; holdForWave still decides commit vs wait.
        if (this.creep.memory.boostAttempt) this.vacateBoostPad(this.creep);
        this.healSquad(this.creep);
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

    // Close heal does not consume the ranged-attack slot. A pure healer at
    // range 2–3 may rangedHeal; a ranged body leaves that shot alone.
    preHealFocus(creep, focus) {
        if (!focus || !focus.pos || !creep.hasActiveBodyparts(HEAL)) return false;
        if (focus.pos.roomName !== creep.pos.roomName) return false;
        const range = creep.pos.getRangeTo(focus);
        if (range > 3) return false;
        if (range <= 1) {
            creep.heal(focus);
            creep._closePreHeal = true;
            return true;
        }
        if (creep.hasActiveBodyparts(RANGED_ATTACK)) return false;
        creep.rangedHeal(focus);
        return true;
    }

    // Duos and quads share this. In the destination room one plan covers the
    // four bodies. Outside it, a confident habit still pre-heals and
    // healInRange remains the fallback.
    healSquad(creep) {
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
        return require('module.boostClaim').boostStillOpen(creep && creep.memory);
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
        if (!lab) return false;
        if (creep.pos.getRangeTo(lab) <= 1) return true;
        creep.shibMove(lab, {range: 1, forceSolo: true});
        return true;
    }

    shouldAttemptBoost() {
        const creep = this.creep;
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

        // Snake trail for duo followers: every tick we publish where we currently
        // are, so the follower can step into the tile we're about to vacate.
        // Writing this BEFORE move logic means the value reflects the leader's
        // pre-move position regardless of tick processing order.
        creep.memory.lastPos = {x: creep.pos.x, y: creep.pos.y, roomName: creep.pos.roomName};
        this.recordSquadSiegeDeparture(creep);

        // ensure all creeps in the squad have the same operation, and set followers to have the leaders operation
        if (creep.memory.operation) {
            const squad = this.getSquad();
            const squadOperation = creep.memory.operation;
            for (const member of squad) {
                if (member.memory.operation !== squadOperation) {
                    member.memory.operation = squadOperation;
                }
            }
        }


        const squad = this.getSquad();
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
            return;
        }

        // Committed waitFor remnant with no living members: dest 25,25 is a solo hop.
        // Uncommitted empty leaders must fall through to holdForWave (bind/abort).
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (waitFor > 1 && !squad.length && creep.memory.destination !== creep.room.name
            && this.isSquadCommitted(creep)) {
            creep.fleeHome(true);
            return;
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
        } else if (this.room.hostileCreeps.length || this.room.hostileStructures.length) {
            const hostile = creep.findClosestEnemy(false, false);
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
        const lockingEntry = this.lockingDestEntry(creep);

        // Uncommitted waitFor (including the walk back to formColony) must
        // reach holdForWave. Kite/retreat on that walk peeled them off bind.
        // A dump the armor cannot heal still pulls them out, including off
        // the entry lock — that hop is how a squad dies on the first tile.
        if (!forming && this.incomingExceedsSurvival(creep, fullSquad)) {
            creep.memory.retreating = true;
            this.noteSquad(creep, 'retreat', 'incoming');
            this.retreatSquad(creep);
            return;
        }
        if (!forming && !lockingEntry && this.shouldRetreat(creep, fullSquad)) {
            this.noteSquad(creep, 'retreat', 'shouldRetreat');
            this.retreatSquad(creep);
            return;
        }

        // Ranged kites off ATTACK threats. Melee loadout stays in swing range.
        if (!forming && !this.isMeleeLoadout(creep) && this.kiteFromMelee(creep)) return;

        // New waitFor waves stay in the colony until full, renewed, and boosted.
        // A shape-ready leader used to fall through and path out before commit.
        const homeWait = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
        if (homeWait > 1 && !this.isSquadCommitted(creep)) {
            this.noteSquad(creep, 'forming', 'waitFor ' + homeWait);
            this.holdForWave(creep);
            return;
        }
        if (this.remnantHome(creep)) return;
        if (this.holdInsideTarget(creep)) return;
        if (this.steerOffSideEdge(creep)) return;
        if (this.holdForWave(creep)) return;
        if (this.crossAsPair(creep)) return;
        if (this.fileQuad(creep)) return;

        // Committed quad: don't walk out of the bunker until everyone is nearby.
        if (this.gatherBeforeDepart(creep)) return;

        // Refill trip: head home when undermanned or running low on TTL (safe rooms only)
        if (this.handleRefillTrip(creep, squad)) return;

        if (this.squadRenewal(creep)) return true;

        // Packed square: turn in place before the step, so the move does not
        // overwrite the rotation. One tick of facing, then the path resumes.
        if (!forming && this.rotatePackedQuad(creep)) return;

        // Duo/quad transit never called borderPatrol, so a cleared remote was
        // camped until the squad died. Cold dest: hold the exit and leave.
        if (this.releaseBorderPatrol(creep, fullSquad)) return;

        // Hold the formation on the dest-facing exit until every live member is
        // in the blob, then slide in together. Without this the leader walks
        // in with whoever is adjacent.
        if (this.holdForSquadEntry(creep, squad)) return;

        const needsFormation = this.needsSquadFormation(creep);

        if (needsFormation) {
            const isReady = this.squadReadyToFight(creep, squad);

            if (isReady) {
                if (!creep.memory.initialFormUp) creep.memory.initialFormUp = true;
                if (creep.memory.operation === 'roomDenial' || creep.memory.operation === 'stronghold'
                    || this.isQuad(creep)) {
                    this.leadPackedQuad(creep);
                } else if (creep.memory.operation) {
                    this.operationManagement();
                } else if (creep.memory.destination) {
                    this.destinationManagement();
                } else {
                    creep.handleMilitaryCreep();
                }
            } else {
                if (this.snakeTerrainChoke(creep, squad)) return;
                if (creep.memory.quadWiden) return;
                // In dest an unpacked quad lost the hop. Stay inland — walking
                // to the staging exit teleports out of dest.
                if (creep.memory.destination === creep.room.name && this.isQuad(creep)) {
                    this.recoverUnpackedQuad(creep);
                    return;
                }
                // A fitting 2×2 here beats hugging the exit. holdAtExit used to
                // return true at range 1 of any exit and skip findStaging.
                const viable = this.isCurrentPosViable(creep);
                if (!(this.isQuad(creep) && viable)
                    && !this.holdAtExit(creep, squad) && !viable) {
                    const stagingTarget = this.findStaging(creep);
                    if (stagingTarget) creep.shibMove(stagingTarget, {range: 0, forceSolo: true});
                }
            }
        } else {
            // Safe room, home, or duo: one solo move. denyRoom also paths, so skip
            // it here or the two shibMoves fight (last write wins, two PathFinders).
            // Already in dest is the fight. transitToOpTarget(25,25, range 22)
            // is satisfied on the south door, so a formed duo never stepped
            // toward the spawn.
            this.clearQuadSnake(creep);
            if (creep.memory.destination && creep.room.name === creep.memory.destination
                && (creep.memory.operation === 'roomDenial' || creep.memory.operation === 'stronghold')) {
                this.leadPackedQuad(creep);
            } else if (creep.memory.destination) {
                this.transitToOpTarget(creep);
            } else if (creep.memory.operation) {
                this.operationManagement();
            } else {
                creep.handleMilitaryCreep();
            }
        }
    }

    handleFollower() {
        const leader = Game.getObjectById(this.creep.memory.groupLeader);
        if (!leader) {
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

        // Uncommitted waitFor (home or walking in) must reach holdForWave.
        // A leader step, rotation, or unpack recovery already queued this
        // body's move. Kiting after that walks them back out of dest.
        if (!forming && !leader.memory.quadSnake
            && leader.memory.squadRotateTick !== Game.time
            && leader.memory.squadMoveTick !== Game.time
            && !this.isMeleeLoadout(this.creep)
            && this.kiteFromMelee(this.creep)) return;

        if (waitFor > 1 && !this.isSquadCommitted(this.creep)) {
            this.holdForWave(this.creep);
            return;
        }
        if (this.crossAsPair(this.creep)) return;
        if (this.fileQuad(this.creep)) return;
        if (this.homeExitDue(this.creep) && this.edgeDepth(this.creep.pos) > 1) return;
        if (this.tookSquadMove(this.creep)) return;

        // Leader already issued the coordinated step (including a dest hop).
        if (leader.memory.squadMoveTick === Game.time || leader.memory.squadKiteTick === Game.time
            || leader.memory.squadRotateTick === Game.time) return;

        const dest = this.creep.memory.destination || leader.memory.destination;
        const grouped = (leader.memory.squadMembers || []).length >= 1;
        // Duo / choke snake on dest landing: inland so we do not sit on the
        // exit. Packed 2×2 dest is a normal hop — the leader's squad step walks us.
        if (dest && this.creep.room.name === dest && this.onRoomExitTile(this.creep.pos)
            && (this.snakesFormation(leader) || leader.memory.quadSnake)) {
            const inland = inlandOffExit(this.creep.pos);
            if (inland && !this.creep.fatigue) {
                const next = posAfterMove(this.creep.pos, inland);
                if (next && next.roomName === dest && !onExitTile(next)
                    && !next.checkForImpassible(false, true)) {
                    this.creep.move(inland);
                }
            }
            return;
        }
        // Already in dest. Chasing a leader still in staging walks us back out.
        if (dest && this.creep.room.name === dest && leader.room.name !== dest) {
            if (this.creep.handleMilitaryCreep(false, true, false)) return;
            return;
        }
        // Dest-facing staging pad. Sitting here teleports. Duo: hop if the
        // leader is in dest, sit if they are on the pad with us, otherwise
        // step inland so we do not enter alone. Quad snake / far from blob:
        // same inland (squadMove walks packed 2×2 through).
        if (grouped && dest && this.creep.room.name !== dest && this.onDestFacingExit(this.creep, dest)
            && (this.snakesFormation(leader) || leader.memory.quadSnake
                || formationRange(this.creep.pos, leader.pos) > 2)) {
            if (this.snakesFormation(leader)) {
                if (leader.room.name === dest) {
                    const hop = this.canHopIntoDest(this.creep, dest);
                    if (hop) this.creep.move(hop);
                    return;
                }
                const leaderOnPad = leader.room.name === this.creep.room.name
                    && this.onDestFacingExit(leader, dest);
                if (leaderOnPad) {
                    if (!this.creep.pos.isNearTo(leader.pos)) {
                        this.creep.shibMove(leader, {range: 1, forceSolo: true});
                    }
                    return;
                }
            }
            const inland = inlandOffExit(this.creep.pos);
            if (inland && !this.creep.fatigue) {
                const next = posAfterMove(this.creep.pos, inland);
                if (next && next.roomName === this.creep.room.name
                    && !next.checkForImpassible(false, true)) {
                    this.creep.move(inland);
                    return;
                }
            }
            if (formationRange(this.creep.pos, leader.pos) <= 2) {
                if (this.isQuad(leader)) {
                    this.getInPosition(this.creep, leader);
                }
                return;
            }
            if (leader.room.name === this.creep.room.name) {
                if (this.snakesFormation(leader)) {
                    if (!this.creep.pos.isNearTo(leader.pos)) {
                        this.creep.shibMove(leader, {range: 1, forceSolo: true});
                    }
                } else {
                    this.getInPosition(this.creep, leader);
                }
            } else {
                const dir = exitDirectionTo(this.creep.room.name, dest);
                const along = leader.pos.roomName === dest ? leader.pos : this.creep.pos;
                const spot = dir && this.alignExitSpot(this.creep, dir, along, leader);
                if (spot && (this.creep.pos.x !== spot.x || this.creep.pos.y !== spot.y)) {
                    this.creep.shibMove(spot, {range: 0, forceSolo: true});
                }
            }
            return;
        }

        // Duo movement: pure snake. Target the leader's previous tile (the one they
        // are vacating this tick) so we trail through 1-tile corridors, exit lines,
        // and tight terrain without any formation math. Falls back to a range-1
        // follow when we're catching up or when lastPos is in another room
        // (mid-transition — shibMove handles the cross-room routing).
        if (this.snakesFormation(leader) || leader.memory.quadSnake) {
            // Leader already in dest: line up on this side of the exit and wait
            // for the coordinated hop. Chasing the leader is 1-at-a-time entry
            // unless quadSnake — then the 2×2 cannot fit and we trail the hole.
            if (dest && leader.room.name === dest && this.creep.room.name !== dest) {
                const dir = exitDirectionTo(this.creep.room.name, dest);
                if (dir) {
                    if (leader.memory.quadSnake || this.onDestFacingExit(this.creep, dest)) {
                        if (this.canHopIntoDest(this.creep, dest)) this.creep.move(dir);
                        else if (!this.onDestFacingExit(this.creep, dest)) {
                            const spot = this.alignExitSpot(this.creep, dir, leader.pos, leader);
                            if (spot && (this.creep.pos.x !== spot.x || this.creep.pos.y !== spot.y)) {
                                this.creep.shibMove(spot, {range: 0, forceSolo: true});
                            }
                        }
                        return;
                    }
                    if (formationRange(this.creep.pos, leader.pos) <= 1) return;
                    const spot = this.alignExitSpot(this.creep, dir, leader.pos, leader);
                    if (spot && (this.creep.pos.x !== spot.x || this.creep.pos.y !== spot.y)) {
                        this.creep.shibMove(spot, {range: 0, forceSolo: true});
                    }
                    return;
                }
            }
            const lp = leader.memory.lastPos;
            if (this.creep.pos.isNearTo(leader.pos) && lp && lp.roomName === this.creep.pos.roomName) {
                if (this.creep.pos.x !== lp.x || this.creep.pos.y !== lp.y) {
                    this.creep.shibMove(new RoomPosition(lp.x, lp.y, lp.roomName), {range: 0, forceSolo: true});
                }
                // Already standing on leader's previous tile — stay put, leader will move first.
            } else {
                this.creep.shibMove(leader, {range: 1, forceSolo: true});
            }
            return;
        }

        // Same predicate as the leader so unarmed hostiles don't pack followers
        // around a solo-transiting origin.
        if (this.homeFile(this.creep, leader)) {
            const tile = this.routeExitTile(this.creep);
            if (tile) {
                this.creep.shibMove(tile, {range: 0, forceSolo: true, ignoreCreeps: false});
                return;
            }
        }
        if (this.needsSquadFormation(leader)) {
            this.getInPosition(this.creep, leader);
        } else {
            // Home gather: close on the leader (already at labs) instead of
            // walking back to the muster pad.
            if (this.inHomeColony(this.creep) && this.isSquadCommitted(this.creep)
                && leader.memory.misc && !leader.memory.misc.gatherDone) {
                this.creep.shibMove(leader, {range: 1, forceSolo: true});
                return;
            }
            this.creep.shibMove(leader, {range: 2, forceSolo: true});
        }
    }

    handleSolo() {
        const creep = this.creep;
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
    leaderTransit(target, options = {}) {
        // Home departure inland is homeExit's one step. The door file owns the edge.
        if (this.homeExitDue(this.creep) && this.edgeDepth(this.creep.pos) > 1) return true;
        if (this.tookSquadMove(this.creep)) return true;
        // Never forceSolo into dest. That path is 1-at-a-time entry
        // (leader hops, each follower independently chases).
        const dest = this.creep.memory.destination;
        // findRoute walks around tower rooms, so the "route exit" from W0N1
        // was the west edge. The forward exit is the neighbor that is closer
        // to the target. A committed quad at home uses that tile, including
        // when it is still counted as a snake.
        if (this.isSquadCommitted(this.creep) && this.isQuad(this.creep) && dest
            && this.creep.room.name !== dest
            && target && target.roomName && target.roomName !== this.creep.room.name) {
            if (!this.creep.memory.misc) this.creep.memory.misc = {};
            const misc = this.creep.memory.misc;
            const shaped = this.formationReady(this.creep);
            let choke = false;
            if (!this.inHomeColony(this.creep) && this.creep.room.name !== dest) {
                const nextRoom = this.forwardNeighbor(this.creep.room.name, dest);
                if (nextRoom && !this.quadExitOpen(this.creep.room.name, nextRoom)) choke = true;
            }
            if (shaped && !choke) {
                misc.reformTick = undefined;
                misc.fileLine = undefined;
            } else if (!misc.reformTick) {
                misc.reformTick = Game.time;
            }
            const age = misc.reformTick ? Game.time - misc.reformTick : 0;
            const file = !!misc.fileLine || choke || require('siegeSquad').quadTravelMode(age, shaped) === 'file';
            if (file) {
                misc.fileLine = true;
                this.noteSquad(this.creep, 'file', choke ? 'choke' : 'fallback');
            } else if (shaped) {
                this.noteSquad(this.creep, 're-form', 'square');
            }
            if (this.inHomeColony(this.creep) || file) {
                const tile = this.routeExitTile(this.creep);
                if (tile) {
                    target = tile;
                    options = Object.assign({}, options, {range: 0});
                    if (this.inHomeColony(this.creep)) options.ignoreCreeps = false;
                }
            }
        }
        // Duos snake; forceSolo into dest is 1-at-a-time. Packed quads walk
        // dest the same way they walk any other room.
        if (this.snakesFormation(this.creep) && dest && target && target.roomName === dest && this.creep.room.name !== dest
            && exitDirectionTo(this.creep.room.name, dest)) {
            const pad = this.findStaging(this.creep);
            if (pad) {
                return this.creep.shibMove(pad, Object.assign({
                    forceSolo: true,
                    range: 0
                }, options));
            }
            return false;
        }
        if (this.snakesFormation(this.creep)) {
            return this.creep.shibMove(target, Object.assign({forceSolo: true}, options));
        }

        const soloOpts = Object.assign({forceSolo: true}, options);
        const range = options.range != null ? options.range : 1;
        const inRange = !!(target && target.roomName === this.creep.pos.roomName
            && this.creep.pos.getRangeTo(target) <= range);

        // Followers trail at range 2 in a safe room. squadMove waits for a
        // blob that is not forming, then a failed search unpacks them.
        if (!this.needsSquadFormation(this.creep)) {
            this.clearQuadSnake(this.creep);
            if (inRange) return false;
            return this.creep.shibMove(target, soloOpts);
        }

        if (this.creep.memory.quadSnake && !this.quadMustSnake(this.creep, target)) {
            this.clearQuadSnake(this.creep);
        } else if (this.creep.memory.quadSnake) {
            return this.snakeQuadTransit(target, options);
        }

        // Bunker: a 2×2 through spawn/labs fights the economy. Walk out solo
        // and pack in the first room after home. Dest-adjacent home still hops packed.
        const destAdj = !!(dest && exitDirectionTo(this.creep.room.name, dest));
        if (this.inHomeColony(this.creep) && !destAdj) {
            if (inRange) return false;
            return this.creep.shibMove(target, soloOpts);
        }

        if (this.creep.memory.misc && this.creep.memory.misc.fileLine
            && dest && this.creep.room.name !== dest) {
            this.clearQuadSnake(this.creep);
            if (inRange) return false;
            return this.creep.shibMove(target, soloOpts);
        }

        const moved = this.creep.shibSquadMovement(target, options);
        if (moved) return moved;
        if (this.creep.fatigue) return false;
        if (inRange) return false;
        const cache = getShibSquadMove(this.creep);
        if (cache && cache.path && cache.path.length) return false;
        // A failed 2×2 search is not a corridor. Hold the blob; the search
        // hold retries. Snake only on a real 1-wide, or when the exit toward
        // the target has no through-portal.
        if (this.quadMustSnake(this.creep, target)) return this.snakeQuadTransit(target, options);
        return false;
    }

    // 1-at-a-time entry is the dest pad. Anywhere else, trail the target.
    snakeQuadTransit(target, options) {
        this.creep.memory.quadSnake = true;
        if (this.wouldForceSoloEnterDest(target)) {
            if (this.snakeIntoDest(this.creep)) return true;
            const pad = this.findStaging(this.creep);
            if (pad) {
                return this.creep.shibMove(pad, Object.assign({forceSolo: true, range: 0}, options));
            }
            return false;
        }
        return this.creep.shibMove(target, Object.assign({forceSolo: true}, options));
    }

    // Puncture under the leader, a dest hole that cannot host the facing, or
    // the next room's exit has no 2-wide portal. An open tile keeps the 2×2.
    quadMustSnake(creep, target) {
        if (!creep || !this.isQuad(creep)) return false;
        if (this.isTerrainChoke(creep)) return true;
        if ((this.squadOnDestExit(creep) || this.squadSplitAcrossDest(creep))
            && !this.isCurrentPosViable(creep)) return true;
        if (!target || !target.roomName || target.roomName === creep.room.name) return false;
        return !this.quadExitOpen(creep.room.name, target.roomName);
    }

    quadExitOpen(fromRoom, toRoom) {
        if (!fromRoom || !toRoom || fromRoom === toRoom) return true;
        const exits = Game.map.describeExits(fromRoom);
        if (!exits) return true;
        let dir = exitDirectionTo(fromRoom, toRoom);
        let nextRoom = dir ? exits[dir] : null;
        if (!nextRoom) {
            let route = null;
            try {
                route = require('pathRoute').findRoute(fromRoom, toRoom, {useCache: true});
            } catch (e) {
                route = null;
            }
            const next = route && (route[0] === fromRoom ? route[1] : route[0]);
            if (next) {
                const dirs = [TOP, RIGHT, BOTTOM, LEFT];
                for (let i = 0; i < dirs.length; i++) {
                    if (exits[dirs[i]] === next) {
                        dir = dirs[i];
                        nextRoom = next;
                        break;
                    }
                }
            }
        }
        if (!dir || !nextRoom) return true;
        const pairs = require('pathFormation').collectThroughPairs(fromRoom, nextRoom, dir);
        return !!(pairs && pairs.length);
    }

    wouldForceSoloEnterDest(target) {
        const dest = this.creep.memory.destination;
        if (!dest || this.creep.room.name === dest) return false;
        return !!(target && target.roomName === dest);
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
    getInPosition(creep, leader) {
        if (!leader || !creep) return false;
        if (leader.room.name !== creep.room.name) {
            // Straddling the portal. Do not shibMove toward the other room —
            // that sits on the exit and bounces. Leader squad step walks us.
            if (formationRange(creep.pos, leader.pos) <= 2) return true;
            const dest = leader.memory.destination;
            const dir = dest && leader.room.name === dest
                ? exitDirectionTo(creep.room.name, dest) : 0;
            if (dir) {
                // Line up on this side of the dest exit; don't hop in alone.
                const spot = this.alignExitSpot(creep, dir, leader.pos, leader);
                if (spot && (creep.pos.x !== spot.x || creep.pos.y !== spot.y)) {
                    creep.shibMove(spot, {range: 0, forceSolo: true});
                }
                return true;
            }
            return creep.shibMove(leader, {range: 1, forceSolo: true});
        }

        // handleFollower routes snakes through lastPos; this is packed-quad-only.
        if (this.snakesFormation(leader)) return creep.pos.isNearTo(leader.pos);
        const squadSize = (leader.memory.squadMembers || []).length + 1;

        const lp = leader.pos;
        const slotPositions = (offsets) => {
            const out = [];
            for (const {dx, dy} of offsets) {
                const pos = offsetPos(lp, dx, dy);
                if (!pos || tileBlocked(pos, true)) continue;
                out.push(pos);
            }
            return out;
        };

        // Try the leader's current orientation; fall back to the facing with
        // the most walkable slots (e.g., leader cornered against a wall). Write
        // it back — otherwise squadMove keeps the empty facing and the packed
        // blob cannot step.
        const orientation = leader.memory.squadOrientation || 0;
        let slots = slotPositions(followerOffsets(orientation, squadSize));
        if (!slots.length) {
            let bestCount = 0;
            let chosen = orientation;
            for (let o = 0; o < 4; o++) {
                if (o === orientation || !QUAD_OFFSETS[o]) continue;
                const candidate = slotPositions(followerOffsets(o, squadSize));
                if (candidate.length > bestCount) {
                    bestCount = candidate.length;
                    slots = candidate;
                    chosen = o;
                }
            }
            if (bestCount && chosen !== orientation) {
                leader.memory.squadOrientation = chosen;
                if (leader.memory.pendingOrientationFlip) leader.memory.pendingOrientationFlip = undefined;
            }
        }
        if (!slots.length) return false;

        // Occupied: leader, other squad-mates, foreign creeps, and slots already
        // bound this tick. Same-tick claims stop three followers off the pad
        // from all charging offsets[0].
        const occupied = new Set();
        occupied.add(formupKey(lp.x, lp.y, lp.roomName));
        for (const id of leader.memory.squadMembers || []) {
            if (id === creep.id) continue;
            const m = Game.getObjectById(id);
            if (m) occupied.add(formupKey(m.pos.x, m.pos.y, m.pos.roomName));
        }
        for (let i = 0; i < slots.length; i++) {
            const s = slots[i];
            const occupant = s.checkForCreep();
            if (occupant && occupant.id !== creep.id) {
                const mate = occupant.id === leader.id
                    || occupant.memory.groupLeader === leader.id
                    || (leader.memory.squadMembers || []).includes(occupant.id);
                if (mate || !isBumperCandidate(occupant)) occupied.add(formupKey(s.x, s.y, s.roomName));
            }
        }
        const claimed = formupClaims(leader.id);
        for (const id in claimed) {
            if (id !== creep.id) occupied.add(claimed[id]);
        }

        const staleSlide = leader.memory.formupSlide;
        if (staleSlide && staleSlide.tick < Game.time - 1) leader.memory.formupSlide = undefined;

        // Honor a slide before the on-slot stay, otherwise the mate already in
        // formation never leaves the tile the boxed-in follower needs.
        if (this.executeFormupSlide(creep, leader, claimed)) return false;

        // Already on a valid slot? Stay and bind it so later followers skip it.
        for (let i = 0; i < slots.length; i++) {
            if (creep.pos.x === slots[i].x && creep.pos.y === slots[i].y
                && creep.pos.roomName === slots[i].roomName) {
                claimed[creep.id] = formupKey(slots[i].x, slots[i].y, slots[i].roomName);
                return true;
            }
        }

        let bestSlot = null;
        let bestDist = Infinity;
        for (const s of slots) {
            if (s.roomName !== creep.pos.roomName) continue;
            if (occupied.has(formupKey(s.x, s.y, s.roomName))) continue;
            const d = creep.pos.getRangeTo(s) + this.meleeSlotBias(creep, leader, s);
            if (d < bestDist) {
                bestDist = d;
                bestSlot = s;
            }
        }

        if (!bestSlot) {
            // Packed across an exit: wrapped slots are in the other room.
            // Stay rather than shibMove, which peels off the 2×2.
            if (formationRange(creep.pos, leader.pos) <= 1) return true;
            if (!creep.pos.isNearTo(leader.pos)) {
                creep.shibMove(leader, {range: 1, forceSolo: true});
            }
            return false;
        }

        // Boxed behind the blob: an on-slot mate slides into the empty slot
        // and this creep takes the vacated tile. Do this before claiming the
        // far empty so the swap isn't fighting shibMove around the 2×2.
        const range = creep.pos.getRangeTo(bestSlot);
        if (range > 1 && this.requestFormupSlide(creep, leader, slots, claimed, bestSlot)) {
            return false;
        }

        claimed[creep.id] = formupKey(bestSlot.x, bestSlot.y, bestSlot.roomName);

        // Range 1–2: one greedy step. shibMove costs squad-mates at 100 and
        // routes around the blob; a direct intent also lets the swap rule
        // resolve two followers exchanging tiles.
        if (range <= 2) {
            const dir = creep.pos.getDirectionTo(bestSlot);
            if (dir) {
                if (range === 1) {
                    const dest = leader.memory.destination;
                    if (dest && wouldEnterDest(creep.pos, dir, dest)) return false;
                    const occupant = bestSlot.checkForCreep();
                    if (occupant && occupant.id !== creep.id && occupant.id !== leader.id) {
                        if (!yieldOccupant(occupant, bestSlot)) return false;
                    }
                    creep.move(dir);
                    return false;
                }
                const next = creep.pos.positionAtDirection(dir);
                if (next && next.roomName === creep.pos.roomName
                    && !occupied.has(formupKey(next.x, next.y, next.roomName))
                    && !next.checkForImpassible(false, true)) {
                    const occupant = next.checkForCreep();
                    if (!occupant || occupant.id === creep.id) {
                        creep.move(dir);
                        return false;
                    }
                }
            }
        }

        // Already in dest. A wrapped slot is the next room — walking it hops
        // the remnant out. Stay and let the leader's recovery step them.
        const destRoom = leader.memory.destination;
        if (destRoom && creep.room.name === destRoom && bestSlot.roomName !== destRoom) return true;

        creep.shibMove(bestSlot, {range: 0, forceSolo: true});
        return false;
    }

    // On-slot mate adjacent to both the boxed-in follower and the empty slot.
    // Sliding that mate into the empty (and this creep into the vacated tile)
    // packs the 2×2 when walls block walking around the blob. Leader stays put
    // — moving them translates every slot.
    findFormupSlider(creep, leader, slots, emptySlot) {
        for (const id of leader.memory.squadMembers || []) {
            if (id === creep.id) continue;
            const mate = Game.getObjectById(id);
            if (!mate || mate.spawning || mate.fatigue) continue;
            if (mate.pos.roomName !== creep.pos.roomName) continue;
            if (creep.pos.getRangeTo(mate) !== 1) continue;
            if (mate.pos.getRangeTo(emptySlot) !== 1) continue;
            if (mate.pos.isEqualTo(emptySlot)) continue;
            let onSlot = false;
            for (let i = 0; i < slots.length; i++) {
                if (mate.pos.isEqualTo(slots[i])) {
                    onSlot = true;
                    break;
                }
            }
            if (onSlot) return mate;
        }
        return null;
    }

    requestFormupSlide(creep, leader, slots, claimed, emptySlot) {
        const existing = formupSlideFor(leader.id) || leader.memory.formupSlide;
        if (existing && existing.tick >= Game.time - 1 && existing.stuckId !== creep.id) {
            return false;
        }
        if (existing && existing.stuckId === creep.id && existing.tick >= Game.time - 1) {
            return this.executeFormupSlide(creep, leader, claimed);
        }

        const slider = this.findFormupSlider(creep, leader, slots, emptySlot);
        if (!slider) return false;

        const slideDir = slider.pos.getDirectionTo(emptySlot);
        const takeDir = creep.pos.getDirectionTo(slider.pos);
        if (!slideDir || !takeDir) return false;

        const dest = leader.memory.destination;
        if (dest && (wouldEnterDest(slider.pos, slideDir, dest) || wouldEnterDest(creep.pos, takeDir, dest))) {
            return false;
        }

        const slide = {
            sliderId: slider.id,
            stuckId: creep.id,
            emptyX: emptySlot.x,
            emptyY: emptySlot.y,
            vacateX: slider.pos.x,
            vacateY: slider.pos.y,
            roomName: slider.pos.roomName,
            tick: Game.time
        };
        setFormupSlide(leader.id, slide);
        leader.memory.formupSlide = slide;
        slider.move(slideDir);
        creep.move(takeDir);
        claimed[creep.id] = formupKey(slide.vacateX, slide.vacateY, slider.pos.roomName);
        claimed[slider.id] = formupKey(slide.emptyX, slide.emptyY, slider.pos.roomName);
        return true;
    }

    executeFormupSlide(creep, leader, claimed) {
        let slide = formupSlideFor(leader.id);
        if (!slide && leader.memory.formupSlide && leader.memory.formupSlide.tick >= Game.time - 1) {
            slide = leader.memory.formupSlide;
            setFormupSlide(leader.id, slide);
        }
        if (!slide) return false;
        if (slide.sliderId !== creep.id && slide.stuckId !== creep.id) return false;

        const dest = leader.memory.destination;
        const roomName = slide.roomName || creep.pos.roomName;
        if (creep.id === slide.sliderId) {
            if (creep.pos.roomName !== roomName
                || creep.pos.x !== slide.vacateX || creep.pos.y !== slide.vacateY) {
                if (slide.tick < Game.time) leader.memory.formupSlide = undefined;
                return false;
            }
            const empty = new RoomPosition(slide.emptyX, slide.emptyY, roomName);
            if (empty.checkForImpassible(false, true)) {
                leader.memory.formupSlide = undefined;
                return false;
            }
            const occupant = empty.checkForCreep();
            if (occupant && occupant.id !== creep.id && occupant.id !== slide.stuckId) {
                leader.memory.formupSlide = undefined;
                return false;
            }
            const dir = creep.pos.getDirectionTo(empty);
            if (!dir || (dest && wouldEnterDest(creep.pos, dir, dest))) return false;
            creep.move(dir);
            claimed[creep.id] = formupKey(slide.emptyX, slide.emptyY, roomName);
            return true;
        }

        if (creep.pos.roomName !== roomName) return false;
        const vacate = new RoomPosition(slide.vacateX, slide.vacateY, roomName);
        if (creep.pos.getRangeTo(vacate) !== 1) return false;
        const dir = creep.pos.getDirectionTo(vacate);
        if (!dir || (dest && wouldEnterDest(creep.pos, dir, dest))) return false;
        creep.move(dir);
        claimed[creep.id] = formupKey(slide.vacateX, slide.vacateY, roomName);
        return true;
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

    roomHasSquadThreats(room) {
        if (!room) return false;
        if (room.hostileStructures && room.hostileStructures.length) return true;
        const hostiles = room.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (c && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))) return true;
        }
        return false;
    }

    // Safe rooms travel loose. Pack for a fight, the staging room, or the
    // dest-adjacent hop. Home stays loose unless dest shares an exit — a 2×2
    // in the bunker fights the economy. Duos still snake.
    needsSquadFormation(creep) {
        if (!creep || !creep.room) return false;
        if (this.snakesFormation(creep)) return false;
        const dest = creep.memory.destination;
        if (this.inHomeColony(creep)) {
            return !!(dest && exitDirectionTo(creep.room.name, dest));
        }
        if (dest && (exitDirectionTo(creep.room.name, dest)
            || (creep.memory.misc && creep.memory.misc.stagingRoom === creep.room.name))) {
            return true;
        }
        return this.roomHasSquadThreats(creep.room);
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

    // Duo dest pad: kite/retreat peels the pair and someone hops alone.
    // Packed 2×2 dest is a normal room hop — they still kite.
    lockingDestEntry(creep) {
        if (!creep || !creep.memory) return false;
        if (this.isQuad(creep) && !creep.memory.quadSnake) return false;
        const dest = creep.memory.destination;
        if (!dest) return false;
        if (this.squadSplitAcrossDest(creep, dest)) return true;
        if (this.squadOnDestExit(creep)) return true;
        if (creep.room.name === dest) return false;
        if (!exitDirectionTo(creep.room.name, dest)) return false;
        return this.onDestFacingExit(creep, dest);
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

    // Memory only. A mate read on this tick may not carry the prototype
    // methods, and a leftover neededBoosts pin is not "still missing".
    memberHasRequiredSiegeBoosts(c) {
        if (!c || !c.memory) return false;
        return require('module.boostClaim').boostComplete(c.memory, this.partCounts(c));
    }

    memberHasPinnedMoveBoost(c) {
        if (!c || !c.memory) return false;
        if (c.memory.optionalBoostReleased) return true;
        const nb = c.memory.neededBoosts;
        if (!nb || !nb.moveBoost) return true;
        const gaps = require('module.boostClaim').boostGaps(c.memory, this.partCounts(c));
        return gaps.indexOf(nb.moveBoost) < 0;
    }

    // How long the wave's hasBoosted set has sat unchanged. A lab that never
    // refills used to hold form-up until TTL.
    waveHasOpenBoost(creep) {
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
        const gaps = [];
        for (let i = 0; i < wave.length; i++) {
            const member = wave[i];
            if (!member || !member.memory) continue;
            const missing = require('module.boostClaim').boostGaps(member.memory, this.partCounts(member));
            if (missing.length) gaps.push({name: member.name, compounds: missing});
            else require('module.boostClaim').boostComplete(member.memory, this.partCounts(member));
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
        const mates = [];
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (this.isSameWaveMate(creep, c)) mates.push(c);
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
        let leader = sorted[0];
        if (leader.memory.misc && leader.memory.misc.loadout === 'melee') {
            for (let i = 0; i < sorted.length; i++) {
                if (sorted[i].hasActiveBodyparts(ATTACK)) {
                    leader = sorted[i];
                    break;
                }
            }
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

    formLeader(creep) {
        if (!creep || !creep.memory) return creep;
        if (creep.memory.leader) return creep;
        const id = creep.memory.groupLeader;
        const leader = id && Game.getObjectById(id);
        return leader || creep;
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

    // Cost of one tile. 255 is blocked (wall, structure, construction site,
    // planned extension). 1 is a road. 0 is open. The footprint search
    // prefers open ground.
    tileFormCost(room, x, y) {
        if (!room || x < 1 || y < 1 || x > 48 || y > 48) return 255;
        const terrain = room.getTerrain && room.getTerrain();
        if (terrain && terrain.get(x, y) === TERRAIN_MASK_WALL) return 255;
        let road = false;
        if (room.lookForAt) {
            const structs = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
            for (let i = 0; i < structs.length; i++) {
                const t = structs[i] && structs[i].structureType;
                if (t === STRUCTURE_ROAD) road = true;
                else if (t) return 255;
            }
            const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || [];
            for (let i = 0; i < sites.length; i++) {
                const t = sites[i] && sites[i].structureType;
                if (t && t !== STRUCTURE_ROAD) return 255;
            }
        }
        const planned = room.memory && room.memory._planned;
        if (planned && planned[x + ',' + y]) return 255;
        return road ? 1 : 0;
    }

    // Duos close on their partner, the same range-1 follow the exit code
    // uses. Quads call getInPosition, the packed 2×2 filler. A partial
    // slot map is never stored.
    walkToShape(creep) {
        if (!creep || !creep.pos) return false;
        // Forming at home. A path to a slot must not step onto the exit.
        if (!this.isSquadCommitted(creep) && this.edgeDepth(creep.pos) <= 1) {
            const inland = this.inlandDir(creep.pos);
            if (inland && !creep.fatigue) creep.move(inland);
            return true;
        }
        const wave = this.squadForWave(creep);
        const quad = wave.length >= 4;
        if (!creep.memory.misc) creep.memory.misc = {};
        if (quad && !creep.memory.leader) {
            const leader = this.formLeader(creep);
            if (leader && leader !== creep) return this.getInPosition(creep, leader);
        }
        let partner = null;
        let best = Infinity;
        const meWeapon = creep.hasActiveBodyparts && (creep.hasActiveBodyparts(ATTACK) || creep.hasActiveBodyparts(WORK))
            && !(creep.hasActiveBodyparts(HEAL));
        for (let i = 0; i < wave.length; i++) {
            const other = wave[i];
            if (!other || other.id === creep.id || !other.pos || other.pos.roomName !== creep.pos.roomName) continue;
            const otherWeapon = other.hasActiveBodyparts && (other.hasActiveBodyparts(ATTACK) || other.hasActiveBodyparts(WORK))
                && !(other.hasActiveBodyparts(HEAL));
            if (meWeapon === !!otherWeapon && !quad) continue;
            const d = creep.pos.getRangeTo(other);
            if (d < best) {
                best = d;
                partner = other;
            }
        }
        if (!partner) return false;
        const dist = creep.pos.getRangeTo(partner);
        const prev = creep.memory.misc.formDist;
        if (prev != null && dist >= prev) creep.memory.misc.formStuck = (creep.memory.misc.formStuck || 0) + 1;
        else creep.memory.misc.formStuck = 0;
        creep.memory.misc.formDist = dist;
        if (dist <= 1 && !quad) return true;
        if ((creep.memory.misc.formStuck || 0) >= 15 && creep.memory.leader) {
            this.repickFormAnchor(creep);
            creep.memory.misc.formStuck = 0;
        } else if ((creep.memory.misc.formStuck || 0) >= 3 && creep.room.lookForAt) {
            const occ = creep.room.lookForAt(LOOK_CREEPS, partner.pos.x, partner.pos.y) || [];
            for (let i = 0; i < occ.length; i++) {
                if (!occ[i] || occ[i].id === creep.id || occ[i].id === partner.id) continue;
                if (typeof yieldOccupant === 'function') yieldOccupant(occ[i], partner.pos);
            }
        }
        if (quad && creep.memory.leader) return false;
        creep.shibMove(partner, {range: 1, forceSolo: true});
        return true;
    }

    repickFormAnchor(creep) {
        const room = creep.room;
        if (!room) return false;
        const blocked = (x, y) => this.tileFormCost(room, x, y) === 255;
        const roads = Object.create(null);
        const labs = room.labs || [];
        let ox = creep.pos.x;
        let oy = creep.pos.y;
        if (labs.length) {
            ox = labs[0].pos.x;
            oy = labs[0].pos.y;
        }
        const spot = require('siegeSquad').pickFootprint({x: ox, y: oy}, 1, 1, blocked, roads);
        if (!spot) return false;
        const goal = new RoomPosition(spot.x, spot.y, room.name);
        creep.shibMove(goal, {range: 0, forceSolo: true});
        return true;
    }

    goToMusterPad(creep) {
        const pad = this.findBoostWaitPos(creep);
        if (!pad) return false;
        // Leader sits on the pad; everyone else fills the ring. Range 1 of a
        // range-3 pad can still be range 2 of a spawn, which is off the apron.
        const range = creep.memory.leader ? 0 : 1;
        if (!this.onSpawnApron(creep) && creep.pos.getRangeTo(pad) <= range) return true;
        creep.shibMove(pad, {range, forceSolo: true});
        return true;
    }

    commitSquad(creep, squad) {
        const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || ((squad && squad.length) + 1) || 1;
        const members = (squad && creep.memory.leader) ? squad.concat(creep) : this.squadForWave(creep);
        for (let i = 0; i < members.length; i++) {
            const c = members[i];
            if (!c) continue;
            if (c.clearBoostLabs) c.clearBoostLabs();
            if (!c.memory.misc) c.memory.misc = {};
            c.memory.misc.sealed = true;
            c.memory.misc.committedSize = waitFor;
            c.memory.misc.boostWaitTick = undefined;
            c.memory.initialFormUp = true;
        }
        const dest = creep.memory && creep.memory.destination;
        const live = dest && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
        if (live && !live.launchTick) live.launchTick = Game.time;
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

    mateNeedsLab(creep, lab) {
        if (!lab) return false;
        const wave = this.squadForWave(creep);
        for (let i = 0; i < wave.length; i++) {
            const mate = wave[i];
            if (!mate || mate.id === creep.id || !mate.memory || !mate.memory.boosts) continue;
            const labs = mate.memory.boosts.labs;
            const req = mate.memory.boosts.requestedBoosts;
            if (!labs || !req) continue;
            for (const key in labs) {
                if (labs[key] === lab.id && req[key]) return true;
            }
        }
        return false;
    }

    vacateBoostPad(creep) {
        if (!creep || !creep.memory || !creep.memory.boostAttempt || !creep.pos || !creep.room) return false;
        const labs = creep.room.labs || [];
        const claims = require('module.boostClaim');
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || creep.pos.getRangeTo(lab) > 1) continue;
            if (!claims.shouldVacatePad({done: true, adjacent: true, mateNeeds: this.mateNeedsLab(creep, lab)})) continue;
            if (creep.leaveBoostPad) creep.leaveBoostPad(lab);
            return true;
        }
        return false;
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

    recycleForming(creep, gaps) {
        const dest = creep.memory && creep.memory.destination;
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
        if (typeof log !== 'undefined' && log.a) {
            log.a(`Recycling forming wave in ${roomLink(dest)} — ${detail}.`, 'OPERATIONS:');
        }
        const wave = this.sameWaveLive(creep);
        const members = wave && wave.length ? wave : [creep];
        const stuck = Object.create(null);
        for (let i = 0; i < list.length; i++) if (list[i].name) stuck[list[i].name] = 1;
        const everyone = !list.length;
        for (let i = 0; i < members.length; i++) {
            const c = members[i];
            if (!c || (!everyone && !stuck[c.name])) continue;
            this.dropWaveWait(c);
        }
    }

    // Park clears waitFor. A body that cannot park used to keep it, so the
    // next spawn saw healers at 0 and weapons at 4.
    dropWaveWait(creep) {
        if (!creep) return;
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
            if (creep.memory.leader) {
                this.leaderTransit(new RoomPosition(25, 25, colony), {range: 22});
            } else {
                creep.shibMove(new RoomPosition(25, 25, colony), {range: 22});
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
            if (this.incomingExceedsSurvival(creep, this.squadForWave(creep))) {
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
            this.recycleForming(creep, report.gaps);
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

    // After boost/commit, wait in place until the whole live squad is in this
    // room within range 3. Clock starts only when every member is in the colony.
    // Timeout still needs 3 together so a lab-stuck body cannot hop dest alone.
    gatherBeforeDepart(creep) {
        if (!this.isQuad(creep) || !this.inHomeColony(creep)) return false;
        if (!this.isSquadCommitted(creep)) return false;
        if (!creep.memory.misc) creep.memory.misc = {};
        if (creep.memory.misc.gatherDone) return false;

        const members = this.squadForWave(creep);
        let here = 0;
        let together = 0;
        let missing = false;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || m.spawning || m.room.name !== creep.room.name) {
                missing = true;
                continue;
            }
            here++;
            if (creep.pos.getRangeTo(m) <= 3) together++;
        }

        if (!missing && here >= 2 && together === here) {
            creep.memory.misc.gatherDone = true;
            creep.memory.gatherTick = undefined;
            this.noteSquad(creep, 'depart', 'together');
            return false;
        }

        if (missing) {
            if (creep.memory.gatherTick) creep.memory.gatherTick = undefined;
            this.noteSquad(creep, 'gather', 'missing');
            return true;
        }

        if (!creep.memory.gatherTick) creep.memory.gatherTick = Game.time;
        // Everyone is in the room. Waiting for range 3 used to freeze a
        // loose cluster on the labs, because nothing walked them together.
        if (Game.time - creep.memory.gatherTick >= DEPART_GATHER_TICKS && here >= 2) {
            creep.memory.misc.gatherDone = true;
            creep.memory.gatherTick = undefined;
            this.noteSquad(creep, 'depart', 'timeout');
            return false;
        }
        this.noteSquad(creep, 'gather', 'spread ' + together + '/' + here);
        let farM = null;
        let farD = 0;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || !m.pos || m.pos.roomName !== creep.room.name || m.id === creep.id) continue;
            const d = creep.pos.getRangeTo(m);
            if (d > farD) { farD = d; farM = m; }
        }
        if (farM && farD > 3) creep.shibMove(farM, {range: 1, forceSolo: true});
        return true;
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

    // Walkable dest-facing exit tiles for the 2-wide column/row aligned with
    // `along` (leader). Each follower takes a unique tile so they don't pile
    // onto the leader's column and bounce the hop.
    alignExitSpot(creep, dir, along, leader) {
        const roomName = creep.room.name;
        const terrain = creep.room.getTerrain();
        let x = along.x;
        let y = along.y;
        if (dir === RIGHT) x = 49;
        else if (dir === LEFT) x = 0;
        else if (dir === TOP) y = 0;
        else y = 49;
        const walkable = (tx, ty) => {
            if (tx < 0 || tx > 49 || ty < 0 || ty > 49) return false;
            if (terrain.get(tx, ty) === TERRAIN_MASK_WALL) return false;
            return !new RoomPosition(tx, ty, roomName).checkForImpassible(false, true);
        };

        const candidates = [];
        const add = (tx, ty) => {
            if (!walkable(tx, ty)) return;
            for (let i = 0; i < candidates.length; i++) {
                if (candidates[i].x === tx && candidates[i].y === ty) return;
            }
            candidates.push(new RoomPosition(tx, ty, roomName));
        };

        add(x, y);
        const squadSize = ((leader && leader.memory.squadMembers) || []).length + 1;
        if (leader && this.isQuad(leader)) {
            const orientation = (leader && leader.memory.squadOrientation) || 0;
            const offsets = QUAD_OFFSETS[orientation] || [];
            for (let i = 0; i < offsets.length; i++) {
                const {dx, dy} = offsets[i];
                if ((dir === RIGHT || dir === LEFT) && dx === 0) add(x, y + dy);
                else if ((dir === TOP || dir === BOTTOM) && dy === 0) add(x + dx, y);
            }
        }
        const alongX = dir === TOP || dir === BOTTOM;
        for (let d = 1; d <= 4; d++) {
            if (alongX) {
                add(x + d, y);
                add(x - d, y);
            } else {
                add(x, y + d);
                add(x, y - d);
            }
        }
        if (!candidates.length) return null;

        const occupied = new Set();
        if (leader) {
            for (const id of leader.memory.squadMembers || []) {
                if (id === creep.id) continue;
                const m = Game.getObjectById(id);
                if (m && m.pos.roomName === roomName) occupied.add(formupKey(m.pos.x, m.pos.y, roomName));
            }
        }
        for (let i = 0; i < candidates.length; i++) {
            const s = candidates[i];
            const occupant = s.checkForCreep();
            if (occupant && occupant.id !== creep.id) occupied.add(formupKey(s.x, s.y, s.roomName));
        }
        const claimed = formupClaims((leader && leader.id) || creep.id);
        for (const id in claimed) {
            if (id !== creep.id) occupied.add(claimed[id]);
        }

        const claim = (pos) => {
            claimed[creep.id] = formupKey(pos.x, pos.y, pos.roomName);
            return pos;
        };

        // Soft-assign: already on the dest-facing column, stay — unless the
        // matching dest landing is occupied (front row already in dest). Staying
        // on those two tiles is how the back row never entered.
        const dest = (leader && leader.memory.destination) || creep.memory.destination;
        const leaderInDest = !!(leader && dest && leader.pos.roomName === dest);
        const landingOk = (pos) => !leaderInDest || this.destLandingFree(dest, dir, pos.x, pos.y);
        const coreCount = this.snakesFormation(leader || creep) ? Math.min(1, candidates.length) : Math.min(2, candidates.length);
        for (let i = 0; i < coreCount; i++) {
            if (creep.pos.isEqualTo(candidates[i]) && landingOk(creep.pos)) return claim(creep.pos);
        }

        const pickUnoccupied = (from, to, requireLanding) => {
            let best = null;
            let bestDist = Infinity;
            for (let i = from; i < to; i++) {
                const s = candidates[i];
                if (occupied.has(formupKey(s.x, s.y, s.roomName))) continue;
                if (requireLanding && !landingOk(s)) continue;
                const d = creep.pos.getRangeTo(s);
                if (d < bestDist) {
                    bestDist = d;
                    best = s;
                }
            }
            return best;
        };

        const spot = pickUnoccupied(0, coreCount, true)
            || pickUnoccupied(coreCount, candidates.length, true)
            || pickUnoccupied(0, candidates.length, false);
        return spot ? claim(spot) : null;
    }

    destLandingFree(dest, dir, sx, sy) {
        if (!dest || !dir) return true;
        const land = this.destLandingCoords(dir, sx, sy);
        if (land.x < 0 || land.x > 49 || land.y < 0 || land.y > 49) return false;
        if (!this.destTileWalkable(dest, land.x, land.y, true)) return false;
        const destRoom = Game.rooms[dest];
        if (!destRoom) return true;
        return !new RoomPosition(land.x, land.y, dest).checkForImpassible(false, false);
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

    // A 2-wide swamp exit cannot hold a 2×2. File one or two bodies through,
    // hold the lead two tiles inland, and re-form only once everyone is across.
    fileQuad(creep) {
        if (!this.isSquadCommitted(creep)) return false;
        const leaderNow = creep.memory.leader ? creep : Game.getObjectById(creep.memory.groupLeader);
        const squadN = ((leaderNow && leaderNow.memory && leaderNow.memory.squadMembers) || creep.memory.squadMembers || []).length + 1;
        if (squadN < 4) return false;
        const dest = creep.memory && creep.memory.destination;
        if (!dest || !creep.pos || typeof Game === 'undefined' || !Game.map) return false;
        const members = this.squadForWave(creep);
        if (members.length < 4) return false;
        this.sharedHop(creep);
        const leader = creep.memory.leader ? creep : Game.getObjectById(creep.memory.groupLeader);
        const book = (leader && leader.memory) ? leader : creep;
        if (!book.memory.misc) book.memory.misc = {};
        const misc = book.memory.misc;
        let far = creep.pos.roomName;
        let farDist = Game.map.getRoomLinearDistance(far, dest);
        const rooms = Object.create(null);
        let onExit = false;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || !m.pos) continue;
            rooms[m.pos.roomName] = 1;
            const d = Game.map.getRoomLinearDistance(m.pos.roomName, dest);
            if (d < farDist) {
                farDist = d;
                far = m.pos.roomName;
            }
            if (this.onRoomExitTile(m.pos) || this.oneOffForward(m.pos, dest)) onExit = true;
        }
        const split = Object.keys(rooms).length > 1;
        let allInland = !split;
        if (allInland) {
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                if (!m || !m.pos || m.pos.roomName !== far || this.edgeDepth(m.pos) < 2) {
                    allInland = false;
                    break;
                }
            }
        }
        if (!split) {
            if (!misc.fileRoomTick || misc.fileRoom !== far) {
                misc.fileRoom = far;
                misc.fileRoomTick = Game.time;
            }
            const offDoor = !onExit;
            const together = Game.time - misc.fileRoomTick;
            let shape = false;
            if (offDoor) {
                const spots = [];
                for (let i = 0; i < members.length; i++) {
                    const m = members[i];
                    if (m && m.pos) spots.push({x: m.pos.x, y: m.pos.y});
                }
                shape = require('siegeSquad').shapeReady(spots);
            }
            // The cluster at y=46-48 is already a touching group, but one
            // tile of depth-1 used to keep the file open for the rest of
            // the stall. 25 ticks, then travel anyway.
            const loose = require('siegeSquad').clusterLoose(offDoor ? (function () {
                const spots = [];
                for (let i = 0; i < members.length; i++) {
                    const m = members[i];
                    if (m && m.pos) spots.push({x: m.pos.x, y: m.pos.y});
                }
                return spots;
            })() : []);
            // A T just inside the door used to chase a mate until the window
            // closed. A tight cluster, or a few ticks off the tile, travels.
            if (offDoor && (shape || allInland || loose || together >= 5)) {
                misc.fileSince = undefined;
                misc.fileRoomTick = undefined;
                return false;
            }
            if (offDoor) {
                let mate = null;
                let best = 99;
                for (let i = 0; i < members.length; i++) {
                    const m = members[i];
                    if (!m || m.id === creep.id || !m.pos) continue;
                    const d = creep.pos.getRangeTo(m);
                    if (d > 1 && d < best) {
                        best = d;
                        mate = m;
                    }
                }
                if (mate) creep.shibMove(mate, {range: 1, forceSolo: true});
                return true;
            }
        }
        if (!misc.fileSince) misc.fileSince = Game.time;
        const age = Game.time - misc.fileSince;
        // Let a packed step try the door. If it is still on the exit after
        // 12 ticks, stop re-forming and file through.
        if (!split && age < 12) return false;
        const here = creep.pos.roomName;
        let ahead = far;
        if (!split || here !== far) {
            const exits = Game.map.describeExits(here) || {};
            let next = null;
            let nextDist = Game.map.getRoomLinearDistance(here, dest);
            for (const dir in exits) {
                const name = exits[dir];
                const d = Game.map.getRoomLinearDistance(name, dest);
                if (d < nextDist) {
                    nextDist = d;
                    next = name;
                }
            }
            if (!split) ahead = next;
            else if (here !== far) ahead = far;
        }
        // Just landed on the far side. Step inland. A body still on the near
        // approach (y=1 at a north door) must not be pushed back into the room.
        if (!split && this.edgeDepth(creep.pos) < 2 && !(ahead && this.posFacesDest(creep.pos, ahead))) {
            const toward = ahead && exitDirectionTo(creep.pos.roomName, ahead);
            const approach = (toward === TOP && creep.pos.y <= 2)
                || (toward === BOTTOM && creep.pos.y >= 47)
                || (toward === LEFT && creep.pos.x <= 2)
                || (toward === RIGHT && creep.pos.x >= 47);
            if (!approach) {
                const inland = this.inlandDir(creep.pos);
                if (inland && !creep.fatigue) creep.move(inland);
                return true;
            }
        }
        if (age >= 80 && typeof log !== 'undefined' && log.a && misc.fileLog !== Game.time) {
            misc.fileLog = Game.time;
            log.a(`Filing quad through ${roomLink(ahead || far)} — exit held ${age} ticks.`, 'OPERATIONS:');
        }

        if (split) {
            const near = creep.pos.roomName !== far;
            const hopDir = near ? exitDirectionTo(creep.pos.roomName, far) : 0;
            const intent = require('siegeSquad').quadCrossMoves([{
                name: 'me', x: creep.pos.x, y: creep.pos.y, room: near ? 'near' : 'far',
            }], hopDir).me;
            if (near && intent === 'toExit') {
                if (hopDir && this.posFacesDest(creep.pos, far)) {
                    if (!creep.fatigue) creep.move(hopDir);
                    return true;
                }
                const open = hopDir && this.freeExitTile(creep, hopDir);
                if (open) {
                    if (creep.pos.getRangeTo(open) <= 1) {
                        const step = creep.pos.getDirectionTo(open);
                        if (step && !creep.fatigue) creep.move(step);
                    } else creep.shibMove(open, {range: 0, forceSolo: true});
                    return true;
                }
                if (hopDir && !creep.fatigue) creep.move(hopDir);
                return true;
            }
        }
        if (split && creep.pos.roomName === far) {
            const entry = this.hopInto(far, creep);
            const column = entry ? ((entry.dir === TOP || entry.dir === BOTTOM) ? entry.x : entry.y) : null;
            const step = entry
                ? require('siegeSquad').inlandOffDoor(creep.pos.x, creep.pos.y, entry.dir, column)
                : (this.edgeDepth(creep.pos) < 3 ? this.inlandDir(creep.pos) : 0);
            if (step && !creep.fatigue) creep.move(step);
            let waiting = false;
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                if (!m || !m.pos) continue;
                if (m.pos.roomName !== far) { waiting = true; break; }
                const col = entry ? ((entry.dir === TOP || entry.dir === BOTTOM) ? entry.x : entry.y) : null;
                if (entry && require('siegeSquad').inlandOffDoor(m.pos.x, m.pos.y, entry.dir, col)) {
                    waiting = true;
                    break;
                }
            }
            if (waiting) {
                if (!misc.splitWait) misc.splitWait = Game.time;
                if (!require('siegeSquad').splitWaitDone(Game.time - misc.splitWait, 40)) return true;
                misc.splitWait = undefined;
                this.noteSquad(creep, 'transit', 'split-bound');
                return false;
            }
            misc.splitWait = undefined;
            if (!misc.reformTick) misc.reformTick = Game.time;
            const spots = [];
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                if (m && m.pos) spots.push({x: m.pos.x, y: m.pos.y});
            }
            const shaped = require('siegeSquad').shapeReady(spots);
            const mode = require('siegeSquad').quadTravelMode(Game.time - misc.reformTick, shaped);
            if (mode === 'file') {
                misc.fileLine = true;
                this.noteSquad(creep, 'file', 'fallback');
            } else misc.fileLine = undefined;
            if (shaped) this.noteSquad(creep, 're-form', 'square');
            if (mode === 'pack' && !shaped) return true;
            return false;
        }
        const into = ahead || far;
        const hop = exitDirectionTo(creep.pos.roomName, into);
        if (hop && this.posFacesDest(creep.pos, into)) {
            if (!creep.fatigue) creep.move(hop);
            return true;
        }
        if (hop && !this.posFacesDest(creep.pos, into)) {
            const open = this.freeExitTile(creep, hop);
            if (open) {
                if (creep.pos.getRangeTo(open) <= 1) {
                    const step = creep.pos.getDirectionTo(open);
                    if (step && !creep.fatigue) creep.move(step);
                } else creep.shibMove(open, {range: 0, forceSolo: true});
                return true;
            }
        }
        if (hop && age >= 40 && this.edgeDepth(creep.pos) <= 2) {
            if (!creep.fatigue) creep.move(hop);
            return true;
        }
        let spot = null;
        if (creep.room && creep.room.findExitTo && creep.pos.findClosestByRange) {
            const exit = creep.room.findExitTo(into);
            if (exit > 0) spot = creep.pos.findClosestByRange(exit);
        }
        if (spot) creep.shibMove(spot, {range: 0, forceSolo: true});
        else if (into) creep.shibMove(new RoomPosition(25, 25, into), {range: 20, forceSolo: true});
        return true;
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

    hopInto(roomName, creep) {
        const leader = this.quadLeader(creep);
        const steps = leader && leader.memory && leader.memory.misc && leader.memory.misc.quadHops
            && leader.memory.misc.quadHops.steps;
        if (!steps) return null;
        for (const from in steps) {
            if (steps[from] && steps[from].next === roomName) return steps[from];
        }
        return null;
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
        const dest = creep.memory && creep.memory.destination;
        const leader = this.quadLeader(creep);
        const leaving = this.squadLeaving(creep, leader);
        if (!require('siegeSquad').mayLeaveTarget(!!(dest && creep.room && creep.room.name === dest), leaving)) {
            if (!this.onRoomExitTile(creep.pos)) return false;
            const inland = this.inlandDir(creep.pos);
            if (inland && !creep.fatigue) creep.move(inland);
            return true;
        }
        return false;
    }

    // More than one room behind the leader: walk the shared exit alone.
    catchUpRoute(creep, leader) {
        if (!this.isSquadCommitted(creep) || !leader || !leader.pos || !creep.pos || !Game.map) return false;
        const gap = Game.map.getRoomLinearDistance(creep.pos.roomName, leader.pos.roomName);
        const destRoom = creep.memory && creep.memory.destination;
        const onSide = this.edgeDepth(creep.pos) <= 1 && !(destRoom && this.oneOffForward(creep.pos, destRoom));
        if (gap <= 1 && !onSide) return false;
        const tile = this.routeExitTile(creep);
        if (!tile) return false;
        creep.shibMove(tile, {range: 0, forceSolo: true});
        return true;
    }

    // A committed or forming body on the west wall is not on the way north.
    // The move that put it there was a path to 25,25, or a route that stepped
    // around the corridor. Step back inside and drop that path.
    steerOffSideEdge(creep) {
        if (!creep || !creep.pos || !this.inHomeColony(creep)) return false;
        const dest = creep.memory && creep.memory.destination;
        if (!dest || creep.pos.roomName === dest) return false;
        if (this.edgeDepth(creep.pos) > 1) return false;
        if (this.oneOffForward(creep.pos, dest)) return false;
        const next = this.forwardNeighbor(creep.pos.roomName, dest);
        const dir = next && exitDirectionTo(creep.pos.roomName, next);
        if (dir && this.posFacesDest(creep.pos, next)) return false;
        const inland = this.inlandDir(creep.pos);
        if (!inland) return false;
        if (creep.clearShibMove) creep.clearShibMove();
        if (!this.moveOpen(creep, inland)) {
            const tile = this.routeExitTile(creep);
            if (tile) creep.shibMove(tile, {range: 0, forceSolo: true, ignoreCreeps: false});
        }
        return true;
    }

    // An exit tile with no creep on it, nearest to this body. The last
    // healer was sitting on y=1 because the tile straight ahead was taken.
    freeExitTile(creep, dir) {
        const room = creep.room;
        if (!room || !creep.pos) return null;
        let best = null;
        let bestD = 99;
        for (let i = 1; i <= 48; i++) {
            let x = i;
            let y = i;
            if (dir === TOP) y = 0;
            else if (dir === BOTTOM) y = 49;
            else if (dir === LEFT) x = 0;
            else if (dir === RIGHT) x = 49;
            else return null;
            if (dir === TOP || dir === BOTTOM) x = i;
            else y = i;
            const pos = new RoomPosition(x, y, room.name);
            if (room.getTerrain && room.getTerrain().get(x, y) === TERRAIN_MASK_WALL) continue;
            const occ = room.lookForAt ? (room.lookForAt(LOOK_CREEPS, x, y) || []) : [];
            let blocked = false;
            for (let c = 0; c < occ.length; c++) {
                if (occ[c] && occ[c].id !== creep.id) blocked = true;
            }
            if (blocked) continue;
            const d = Math.max(Math.abs(x - creep.pos.x), Math.abs(y - creep.pos.y));
            if (d < bestD) {
                bestD = d;
                best = pos;
            }
        }
        return best;
    }

    // Leader crosses, follower crosses on the following tick, then both walk
    // two tiles inland before any re-form. A friendly on the tile is shoved.
    crossAsPair(creep) {
        const dest = creep.memory && creep.memory.destination;
        if (!dest || !this.isSquadCommitted(creep)) return false;
        const leader = creep.memory.leader ? creep : Game.getObjectById(creep.memory.groupLeader);
        if (!leader || !leader.pos || !creep.pos) return false;
        const leaderIn = leader.pos.roomName === dest;
        const meIn = creep.pos.roomName === dest;
        const split = leaderIn !== meIn;
        const leaving = this.squadLeaving(creep, leader);
        if (leaving && this.squadRecovered(creep, leader) && creep.pos.roomName !== dest) {
            const outAt = creep.memory.misc && creep.memory.misc.retreatOut;
            const outAge = outAt ? Game.time - outAt : 0;
            const hold = require('siegeSquad').retreatLatch(true, false, outAge, true);
            if (!hold) {
                if (creep.memory.misc) creep.memory.misc.siegeLeave = undefined;
                if (leader.memory && leader.memory.misc) leader.memory.misc.siegeLeave = undefined;
                if (leader.memory) leader.memory.retreating = undefined;
                creep.memory.retreating = undefined;
            }
        } else if (leaving) {
            return this.leaveDest(creep, leader, dest);
        }
        // Off the exit tile the fight takes over. Holding depth < 2 here
        // parked a formed duo on 25,48 and never issued an attack move.
        const onEdge = (meIn && this.onRoomExitTile(creep.pos))
            || (leaderIn && this.onRoomExitTile(leader.pos));
        if (!split && !onEdge && !this.onDestFacingExit(creep, dest) && !this.onDestFacingExit(leader, dest)) {
            return false;
        }
        this.shoveExitFriendlies(creep, dest);
        if (!leaderIn && creep.memory.leader && this.onDestFacingExit(creep, dest)) {
            const hop = this.canHopIntoDest(creep, dest);
            if (hop) creep.move(hop);
            return true;
        }
        if (leaderIn && !meIn && !creep.memory.leader) {
            const dir = exitDirectionTo(creep.room.name, dest);
            if (dir && this.onDestFacingExit(creep, dest)) {
                const hop = this.canHopIntoDest(creep, dest);
                if (hop) creep.move(hop);
                else creep.shibMove(leader, {range: 1, forceSolo: true});
            } else if (leader.pos) {
                creep.shibMove(leader, {range: 1, forceSolo: true});
            }
            return true;
        }
        if (meIn && this.onRoomExitTile(creep.pos)) {
            const dir = this.inlandDir(creep.pos);
            if (dir && !creep.fatigue) creep.move(dir);
            return true;
        }
        if (split) return true;
        return false;
    }

    squadRecovered(creep, leader) {
        const members = [];
        if (creep) members.push(creep);
        if (leader && leader !== creep) members.push(leader);
        const squad = this.squadForWave(creep);
        for (let i = 0; i < squad.length; i++) {
            if (squad[i] && members.indexOf(squad[i]) < 0) members.push(squad[i]);
        }
        if (!members.length) return false;
        let hits = 0;
        let max = 0;
        for (let i = 0; i < members.length; i++) {
            const c = members[i];
            if (!c || c.pos && creep.pos && c.pos.roomName !== creep.pos.roomName && c.pos.roomName === (creep.memory && creep.memory.destination)) {
                return false;
            }
            hits += c.hits || 0;
            max += c.hitsMax || 0;
            if (c.hitsMax && c.hits / c.hitsMax < RETREAT_RECOVERY_THRESHOLD) return false;
        }
        return max > 0 && hits / max >= RETREAT_RECOVERY_THRESHOLD;
    }

    squadLeaving(creep, leader) {
        const flag = (c) => c && c.memory && ((c.memory.misc && c.memory.misc.siegeLeave) || c.memory.retreating);
        return !!(flag(creep) || flag(leader));
    }

    // A damage or squad-size retreat used to path onto the exit, then the
    // next tick hopped back in. Leave one body at a time and do not re-enter.
    leaveDest(creep, leader, dest) {
        if (!creep.memory.misc) creep.memory.misc = {};
        creep.memory.misc.siegeLeave = 1;
        if (leader && leader.memory && leader !== creep) {
            if (!leader.memory.misc) leader.memory.misc = {};
            leader.memory.misc.siegeLeave = 1;
        }
        if (this.tookSquadMove(creep)) return true;
        const staging = (creep.memory.misc && creep.memory.misc.stagingRoom) || creep.memory.colony;
        if (!staging) return true;
        // One path to the staging room. A raw step south from the door was a wall.
        creep.shibMove(new RoomPosition(25, 25, staging), {range: 22, forceSolo: true});
        creep._movedThisTick = Game.time;
        return true;
    }

    shoveExitFriendlies(creep, dest) {
        if (!creep.room || !creep.room.lookForAt) return;
        const spots = [{x: creep.pos.x, y: creep.pos.y}];
        const dir = exitDirectionTo(creep.room.name, dest);
        if (dir) {
            const land = this.destLandingCoords(dir, creep.pos.x, creep.pos.y);
            spots.push(land);
        }
        const squad = this.squadForWave(creep);
        const mine = Object.create(null);
        for (let i = 0; i < squad.length; i++) if (squad[i]) mine[squad[i].id] = 1;
        for (let s = 0; s < spots.length; s++) {
            const occ = creep.room.lookForAt(LOOK_CREEPS, spots[s].x, spots[s].y) || [];
            for (let i = 0; i < occ.length; i++) {
                const other = occ[i];
                if (!other || !other.my || mine[other.id]) continue;
                if (this.edgeDepth(other.pos) > 2) continue;
                const away = this.inlandDir(other.pos);
                if (away && other.move) other.move(away);
            }
        }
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

    squadOnAnyExit(creep) {
        const members = this.squadForWave(creep);
        for (let i = 0; i < members.length; i++) {
            if (members[i] && this.onRoomExitTile(members[i].pos)) return true;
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

    chipDestEntry(creep, dest) {
        const destRoom = Game.rooms[dest];
        if (!destRoom) return false;
        const inDest = creep.room.name === dest;
        const dir = inDest ? this.inwardMoveDir(creep.pos) : exitDirectionTo(creep.room.name, dest);
        if (!dir) return false;
        let x = creep.pos.x;
        let y = creep.pos.y;
        if (!inDest) {
            if (dir === RIGHT) x = 0;
            else if (dir === LEFT) x = 49;
            else if (dir === TOP) y = 49;
            else y = 0;
        }
        const inward = dir === RIGHT ? {dx: 1, dy: 0} : dir === LEFT ? {dx: -1, dy: 0}
            : dir === TOP ? {dx: 0, dy: -1} : {dx: 0, dy: 1};
        const along = inward.dx !== 0 ? {dx: 0, dy: 1} : {dx: 1, dy: 0};
        let best = null;
        let bestHits = Infinity;
        for (let step = 1; step <= 2; step++) {
            for (let k = -1; k <= 1; k++) {
                const tx = x + inward.dx * step + along.dx * k;
                const ty = y + inward.dy * step + along.dy * k;
                if (tx < 1 || tx > 48 || ty < 1 || ty > 48) continue;
                const barrier = this.hostileBarrierAt(new RoomPosition(tx, ty, dest));
                if (!barrier || creep.pos.getRangeTo(barrier) > 3) continue;
                if (barrier.hits < bestHits) {
                    bestHits = barrier.hits;
                    best = barrier;
                }
            }
        }
        return this.applyBreachTarget(creep, best);
    }

    // Unpacked / incomplete waves stay off dest portals. A packed quad walks
    // rooms with shibSquadMovement — same as any other 2×2 step.
    holdForSquadEntry(creep, squad) {
        const live = (creep.memory.squadMembers || []).length + 1;
        if (live < 2 || !creep.memory.destination) return false;
        // Packed 2×2: dest is the same hop as any other room. Duos still hold
        // the pad so they do not snake in 1-at-a-time.
        if (this.isQuad(creep) && !creep.memory.quadSnake) return false;
        if (creep.ensureDenialStaging) creep.ensureDenialStaging();
        const dest = creep.memory.destination;
        const inDest = creep.room.name === dest;
        const sharesExit = !!exitDirectionTo(creep.room.name, dest);
        const split = this.squadSplitAcrossDest(creep, dest);
        // Home that's not dest-adjacent: leave unpacked and pack in the next room.
        if (this.inHomeColony(creep) && !sharesExit && !split) return false;
        if (!inDest && !sharesExit && !split) return false;

        // Intel picked a staging neighbor. Walk around dest even from dest-facing
        // of the wrong (usually closest / hottest) neighbor.
        const staging = creep.memory.misc && creep.memory.misc.stagingRoom;
        const stagingShares = !!(staging && staging !== dest && exitDirectionTo(staging, dest));
        if (!inDest && !split && stagingShares && creep.room.name !== staging) {
            this.leaderTransit(new RoomPosition(25, 25, staging), {range: 22});
            return true;
        }

        const fullSquad = (squad || this.getSquad()).concat(creep);
        const together = this.isFormationPacked(fullSquad, creep);
        const quad = this.isQuad(creep);
        const destDir = exitDirectionTo(creep.room.name, dest);
        const facing = creep.memory.squadOrientation || 0;
        const destOrients = destDir ? this.destExitOrients(destDir) : [];
        const destFacing = !!(destOrients.length && destOrients.includes(facing));
        const frontOpen = !!(destDir && this.destFrontOpen(dest, destDir, creep.pos.x, creep.pos.y, facing));

        // Packed hop only when the leader is on the dest-facing corner and the
        // landing is 2-wide. Trailing-leader and 1-wide holes leak or freeze.
        if (!inDest && quad && together && !creep.memory.quadSnake && destFacing && frontOpen
            && this.quadPresentForEntry(creep, squad)) {
            return false;
        }

        if (inDest) {
            if (this.squadOnDestExit(creep) || split) {
                if (this.stepOffDestExit(creep)) return true;
                this.chipDestEntry(creep, dest);
                return true;
            }
            return false;
        }

        // 2-wide dest face: packed hop. Keep quadSnake on a 1-wide hole so
        // the next tick still snakes instead of waiting for a 2×2 that cannot fit.
        if (!creep.memory.quadSnake || (destDir && this.onDestFacingExit(creep, dest) && frontOpen)) {
            this.clearQuadSnake(creep);
        }

        const exitSpot = this.findStaging(creep);
        const goToExit = () => {
            if (!exitSpot || (creep.pos.x === exitSpot.x && creep.pos.y === exitSpot.y)) return false;
            if (quad && together) this.leaderTransit(exitSpot, {range: 0});
            else creep.shibMove(exitSpot, {range: 0, forceSolo: true});
            return true;
        };

        if (!together) {
            // Dest-inward 2×2 fits here: wait for followers to slot instead of
            // dragging an unpacked blob onto the exit (front row leaks into dest).
            if (quad && !creep.memory.quadSnake) {
                if (destFacing && this.orientationFits(creep, facing)
                    && !this.onSpawnApron(creep)) {
                    return true;
                }
                if (this.onDestFacingExit(creep, dest)) {
                    const fit = destOrients.find(o => this.orientationFits(creep, o));
                    if (fit !== undefined && !this.onSpawnApron(creep)) {
                        if (fit !== facing) creep.memory.squadOrientation = fit;
                        return true;
                    }
                }
            }
            if (quad && (creep.memory.quadSnake || this.onDestFacingExit(creep, dest))
                && this.snakeIntoDest(creep)) return true;
            goToExit();
            return true;
        }

        if (!this.quadPresentForEntry(creep, squad)) {
            goToExit();
            return true;
        }

        if (quad && destDir && !frontOpen && this.snakeIntoDest(creep)) return true;
        if (quad && destDir && !destFacing && goToExit()) return true;
        if (!this.onDestFacingExit(creep, dest) && goToExit()) return true;
        this.chipDestEntry(creep, dest);
        return true;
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

    // Terrain 1-wide: nothing to shoot, 2×2 cannot pack. Leader forceSolo-s
    // through; followers trail like a duo. A long corridor stays a snake one
    // puncture tile at a time. Open floor clears the flag.
    snakeTerrainChoke(creep, squad) {
        if (!this.isQuad(creep)) {
            this.clearQuadSnake(creep);
            return false;
        }
        const full = (squad || this.getSquad()).concat(creep);
        // Packed, or a 2×2 fits here. Dest-exit / split still snake — a fitting
        // strip used to clear the flag and park the leader on a 1-wide landing.
        if (this.isFormationPacked(full, creep)
            || (this.isCurrentPosViable(creep) && !this.squadSplitAcrossDest(creep)
                && !this.squadOnDestExit(creep))) {
            this.clearQuadSnake(creep);
            return false;
        }

        const inward = this.entryInward(creep.pos);
        if (inward && this.pickBorderBreachTarget(creep, 2)) {
            // Followers still on staging need the flag to hop the 1-wide once
            // this dest-exit tile is free. Clearing it parked them on the pad.
            if (!this.squadSplitAcrossDest(creep)) this.clearQuadSnake(creep);
            return false;
        }

        // The doorway tile only. A leftover flag used to solo the rest of the room.
        const onDestHole = this.squadOnDestExit(creep) || this.squadSplitAcrossDest(creep);
        if (!this.isTerrainChoke(creep) && !onDestHole) {
            this.clearQuadSnake(creep);
            return false;
        }
        if (inward) creep.memory.quadSnakeDir = inward;
        if (!creep.memory.quadSnakeDir) {
            const along = this.terrainChokeDir(creep);
            if (along) creep.memory.quadSnakeDir = along;
        }

        creep.memory.quadSnake = true;
        const dir = creep.memory.quadSnakeDir;
        if (dir) {
            const nx = creep.pos.x + dir.dx;
            const ny = creep.pos.y + dir.dy;
            if (nx >= 1 && nx <= 48 && ny >= 1 && ny <= 48) {
                const step = new RoomPosition(nx, ny, creep.room.name);
                if (!step.checkForImpassible(false, true)) {
                    const md = creep.pos.getDirectionTo(step);
                    if (md) creep.move(md);
                    else creep.shibMove(step, {range: 0, forceSolo: true});
                    return true;
                }
            }
        }
        // Whole squad in dest: walk the choke. Split: dest 25,25 is a solo run.
        if (this.squadSplitAcrossDest(creep)) return true;
        creep.shibMove(new RoomPosition(25, 25, creep.room.name), {range: 10, forceSolo: true});
        return true;
    }

    isTerrainChoke(creep) {
        return this.isWallPuncture(creep.pos.x, creep.pos.y, creep.room, creep.room.getTerrain());
    }

    terrainChokeDir(creep) {
        const terrain = creep.room.getTerrain();
        const blocked = (tx, ty) => {
            if (tx < 0 || tx > 49 || ty < 0 || ty > 49) return true;
            if (terrain.get(tx, ty) === TERRAIN_MASK_WALL) return true;
            return !!this.hostileBarrierAt(new RoomPosition(tx, ty, creep.room.name));
        };
        const {x, y} = creep.pos;
        const ns = blocked(x, y - 1) && blocked(x, y + 1);
        const ew = blocked(x - 1, y) && blocked(x + 1, y);
        if (ns && !ew) return {dx: x < 25 ? 1 : -1, dy: 0};
        if (ew && !ns) return {dx: 0, dy: y < 25 ? 1 : -1};
        return {dx: x < 25 ? 1 : x > 25 ? -1 : 0, dy: y < 25 ? 1 : y > 25 ? -1 : 0};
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
        this.clearQuadSnake(creep);
        if (creep.ensureDenialStaging) creep.ensureDenialStaging();
        const staging = creep.memory.misc && creep.memory.misc.stagingRoom;
        const dest = creep.memory.destination;
        if (dest && (creep.room.name === dest || (creep.memory.misc && creep.memory.misc.siegeLeave))) {
            const leader = creep.memory.leader ? creep : Game.getObjectById(creep.memory.groupLeader);
            this.leaveDest(creep, leader || creep, dest);
            return;
        }
        if (staging && creep.room.name !== staging && this.nearDestination(creep)) {
            return this.leaderTransit(new RoomPosition(25, 25, staging), {range: 22});
        }
        const colony = creep.memory.colony;
        if (colony && creep.room.name !== colony) {
            return this.leaderTransit(new RoomPosition(25, 25, colony), {range: 22});
        }
        return creep.fleeHome(true);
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

    destLandingCoords(dir, x, y) {
        let dx = x;
        let dy = y;
        if (dir === RIGHT) dx = 0;
        else if (dir === LEFT) dx = 49;
        else if (dir === TOP) dy = 49;
        else dy = 0;
        return {x: dx, y: dy};
    }

    // Terrain/structure-open dest landing, not occupied, not already claimed
    // this tick. Used to snake a quad through a 1-wide dest hole.
    canHopIntoDest(creep, dest) {
        dest = dest || creep.memory.destination;
        const dir = exitDirectionTo(creep.room.name, dest);
        if (!dir || !this.onDestFacingExit(creep, dest)) return 0;
        if (!this.destLandingWalkable(dest, dir, creep.pos.x, creep.pos.y)) return 0;
        const land = this.destLandingCoords(dir, creep.pos.x, creep.pos.y);
        if (land.x < 0 || land.x > 49 || land.y < 0 || land.y > 49) return 0;
        const destRoom = Game.rooms[dest];
        if (destRoom && new RoomPosition(land.x, land.y, dest).checkForImpassible(false, false)) return 0;
        if (!claimDestLanding(dest, land.x, land.y)) return 0;
        return dir;
    }

    // Leader-only dest-ward step when the 2×2 cannot occupy the next footprint.
    snakeIntoDest(creep) {
        const dest = creep.memory.destination;
        const dir = exitDirectionTo(creep.room.name, dest);
        if (!dir) return false;
        if (this.onDestFacingExit(creep, dest)) {
            const hop = this.canHopIntoDest(creep, dest);
            if (!hop) return false;
            creep.memory.quadSnake = true;
            return creep.move(hop) === OK;
        }
        const next = posAfterMove(creep.pos, dir);
        if (!next || next.roomName !== creep.room.name) return false;
        if (next.checkForImpassible(false, false)) return false;
        if (!this.destLandingWalkable(dest, dir, next.x, next.y)) return false;
        creep.memory.quadSnake = true;
        return creep.move(dir) === OK;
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
            this.leaderTransit(new RoomPosition(setup.x, setup.y, setup.roomName), {range: 0});
            return true;
        }
        this.retreatSquad(creep);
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

    meleeSlotBias(creep, leader, slot) {
        if (!this.isMeleeLoadout(leader) || !slot || !leader || !leader.pos) return 0;
        if (slot.roomName && slot.roomName !== leader.pos.roomName) return 0;
        // Leader is the front corner of the 2×2. Cardinals sit mid, diagonal is
        // the back rank. Tie-break only (0.01) so a closer empty slot still wins.
        const back = Math.abs(slot.x - leader.pos.x) + Math.abs(slot.y - leader.pos.y);
        const wantFront = creep.hasActiveBodyparts(ATTACK) || creep.hasActiveBodyparts(WORK);
        return wantFront ? back * 0.01 : -back * 0.01;
    }

    fireSquadCombat(creep) {
        if (creep.memory && creep.memory.destination && creep.room && creep.room.name === creep.memory.destination
            && creep.memory.target) {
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

    shouldRetreat(creep, fullSquad) {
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

        // Hysteresis: once a health-triggered retreat starts, stay retreating until
        // we both recover above RETREAT_RECOVERY_THRESHOLD AND no member is still
        // critical. A 0.8 average with one creep at 10% should keep us fleeing.
        if (creep.memory.retreating) {
            const inDest = !!(creep.memory.destination && creep.room && creep.room.name === creep.memory.destination);
            if (!creep.memory.misc) creep.memory.misc = {};
            if (inDest) creep.memory.misc.retreatOut = undefined;
            else if (!creep.memory.misc.retreatOut) creep.memory.misc.retreatOut = Game.time;
            const outAge = creep.memory.misc.retreatOut ? Game.time - creep.memory.misc.retreatOut : 0;
            const recovered = squadHealth >= RETREAT_RECOVERY_THRESHOLD && !criticalMember;
            if (require('siegeSquad').retreatLatch(true, inDest, outAge, recovered)) return true;
            creep.memory.retreating = undefined;
            creep.memory.misc.retreatOut = undefined;
            return false;
        }

        if (criticalMember || squadHealth < 0.45 || (squadHealth < 0.7 && trend < -0.05)) {
            creep.memory.retreating = true;
            return true;
        }

        // Engaging squads, not only the first form-up. effectiveHeal is not
        // used: a body retreats when tower plus creep damage, after real
        // TOUGH overflow, exceeds the heal that can reach it.
        if (this.incomingExceedsSurvival(creep, fullSquad)) {
            creep.memory.retreating = true;
            return true;
        }
        return false;
    }

    kiteFromMelee(creep) {
        // Range 1: any ATTACK threat will land a melee swing next tick — kite even if
        // they also carry RANGED_ATTACK, the immediate hit outweighs the trade.
        // Range 2: only pure-melee is worth kiting; a kiting ranged attacker keeps pace.
        const meleeThreats = this.room.hostileCreeps.filter(c => {
            if (!c.hasActiveBodyparts(ATTACK)) return false;
            const range = c.pos.getRangeTo(creep);
            if (range > 2) return false;
            if (range === 1) return true;
            return !c.hasActiveBodyparts(RANGED_ATTACK);
        });
        if (!meleeThreats.length) return false;

        // Follower fast-path: if our leader's shibSquadKite already moved us this
        // tick, the leader's squadMove call queued our movement intent. Return true
        // to short-circuit further follower logic — anything we queue here would
        // either duplicate or override the coordinated direction. Screeps' last-
        // write-wins for move intents protects us from broken tick order, but the
        // CPU saving is worth taking.
        if (creep.memory.groupLeader && !creep.memory.leader) {
            const leader = Game.getObjectById(creep.memory.groupLeader);
            if (leader && (leader.memory.squadKiteTick === Game.time || leader.memory.squadMoveTick === Game.time)) return true;
            // Duo followers snake onto lastPos. Independent kite tears the pair
            // apart — except on the dest pad, where sitting eats the ATTACK hit
            // and lastPos is still the portal.
            if (leader && this.snakesFormation(leader)) {
                const dest = creep.memory.destination || leader.memory.destination;
                if (dest && this.onDestFacingExit(creep, dest)) {
                    const inland = inlandOffExit(creep.pos);
                    if (inland && !wouldEnterDest(creep.pos, inland, dest) && creep.move(inland) === OK) {
                        return true;
                    }
                }
                return false;
            }
            // Quad follower: the leader steps the 2×2. Independent kite unpacks it.
            if (leader && this.isQuad(leader)) return false;
        }

        // Packed quad kite: step the 2×2 as one. Snakes must not use
        // shibSquadKite — squadMove + follower fatigue tears the trail.
        if (creep.memory.leader && this.isQuad(creep)) {
            if (creep.shibSquadKite(2)) {
                creep.memory.squadKiteTick = Game.time;
                clearShibSquadMove(creep);
                return true;
            }
            // Pathfinder failed. One shared step (or a hold) — never fall through
            // to per-creep vectors or the 2×2 tears apart.
            const dir = this.sharedKiteDirection(creep, meleeThreats);
            if (dir && !wouldEnterDest(creep.pos, dir, creep.memory.destination) && creep.move(dir) === OK) {
                const members = (creep.memory.squadMembers || []).map(id => Game.getObjectById(id)).filter(Boolean);
                for (const m of members) {
                    if (formationRange(m.pos, creep.pos) > 2) continue;
                    if (wouldEnterDest(m.pos, dir, creep.memory.destination)) continue;
                    const next = m.pos.positionAtDirection(dir);
                    if (!next || !next.checkForImpassible(false, true)) m.move(dir);
                }
            }
            creep.memory.squadKiteTick = Game.time;
            clearShibSquadMove(creep);
            return true;
        }

        const dir = this.sharedKiteDirection(creep, meleeThreats);
        if (!dir) return false;
        if (wouldEnterDest(creep.pos, dir, creep.memory.destination)) return false;
        if (creep.move(dir) !== OK) return false;
        clearShibSquadMove(creep);
        return true;
    }

    sharedKiteDirection(creep, meleeThreats) {
        const inland = inlandOffExit(creep.pos);
        if (inland) {
            const next = posAfterMove(creep.pos, inland);
            if (next && next.roomName === creep.pos.roomName && !onExitTile(next)
                && !(next.checkForImpassible && next.checkForImpassible(false, true))) {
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
    incomingExceedsSurvival(creep, members) {
        const squad = members && members.length ? members : [creep];
        if (creep._surviveTick === Game.time && creep._surviveN === squad.length) return creep._survive;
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
        const exceeds = !squadSurvivesIncoming(entries);
        creep._surviveTick = Game.time;
        creep._surviveN = squad.length;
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

profiler.registerClass(RoleLongbowSquad, 'longbowSquad');
module.exports = RoleLongbowSquad;