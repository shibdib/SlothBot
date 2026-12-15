/*
 * One owner for a boost claim, the haul that fills it, and the way it ends.
 *
 * Lab memory is the record: neededBoost, amount, paused, requestors,
 * preReservedFor, combat, boostUntil, requested. Spawn, the creep, lab
 * tech, and the lab manager all used to write those fields themselves.
 * A null mineral capacity (energy-only lab, storeCapacity cleared) made
 * every one of those writers treat the open slot as full.
 */

'use strict';

const plan = require('module.reactionPlan');

const OPTIONAL_WAIT = 150;
const LEAVE_TTL = 50;

function mineralCap() {
    return (typeof LAB_MINERAL_CAPACITY === 'number' && LAB_MINERAL_CAPACITY) || 3000;
}

function energyName() {
    return typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
}

function nowTick(now) {
    if (now != null) return now;
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

// Free space for one mineral. A lab that holds a different mineral is 0
// (empty it first). A reported null or 0 on an otherwise open slot is the
// energy-only shape, not a full lab: the mineral channel is still empty.
function mineralSlot(lab, resource) {
    const none = {free: 0, reported: 0, assumed: false};
    if (!lab || !resource || resource === energyName()) return none;
    const have = (lab.store && lab.store[resource]) || 0;
    let reported = 0;
    let reportedNull = false;
    if (lab.store && lab.store.getFreeCapacity) {
        const value = lab.store.getFreeCapacity(resource);
        if (value == null || value !== value) reportedNull = true;
        else reported = value;
    } else reportedNull = true;
    if (lab.mineralType && lab.mineralType !== resource) {
        return {free: 0, reported: reported, assumed: false};
    }
    if (reported > 0) return {free: reported, reported: reported, assumed: false};
    // Genuinely full of this mineral.
    if (!reportedNull && reported === 0 && have > 0) return {free: 0, reported: 0, assumed: false};
    return {free: Math.max(0, mineralCap() - have), reported: reported, assumed: true};
}

function mineralFree(lab, resource) {
    return mineralSlot(lab, resource).free;
}

function energyNeed(lab, mem) {
    const energy = energyName();
    const cap = (lab && lab.store && lab.store.getCapacity && lab.store.getCapacity(energy)) || 2000;
    const mineralAmount = (mem && mem.amount) || 0;
    const per = (typeof LAB_BOOST_MINERAL === 'number' && LAB_BOOST_MINERAL) || 30;
    const each = (typeof LAB_BOOST_ENERGY === 'number' && LAB_BOOST_ENERGY) || 20;
    const parts = Math.ceil(mineralAmount / per) || 1;
    return Math.min(cap, Math.max(parts * each, 400));
}

function labRecord(lab) {
    if (!lab) return null;
    const bag = lab.room && lab.room.memory && lab.room.memory._structureMemory;
    const fromRoom = bag && bag[lab.id];
    if (fromRoom && (fromRoom.neededBoost || !lab.memory)) return fromRoom;
    return lab.memory || fromRoom || null;
}

function creepById(id) {
    if (!id || typeof Game === 'undefined' || !Game.getObjectById) return null;
    return Game.getObjectById(id) || null;
}

function creepByName(name) {
    if (!name || typeof Game === 'undefined') return null;
    if (Game.creeps && Game.creeps[name]) return Game.creeps[name];
    if (typeof Memory !== 'undefined' && Memory.creeps && Memory.creeps[name]) {
        return {egg: true, memory: Memory.creeps[name]};
    }
    return null;
}

// here: boosting in this room. egg: spawned name, body not in Game yet.
// departed: finished or left with no boost procedure still open.
// missing: id/name does not resolve (dead, or a stub that has no Game).
function classify(creep, roomName) {
    if (!creep) return 'missing';
    if (creep.egg) return 'egg';
    const mem = creep.memory;
    if (mem && mem.boostAttempt) return 'departed';
    if (creep.room && roomName && creep.room.name !== roomName && !(mem && mem.boosts)) return 'departed';
    return 'here';
}

function clearClaim(mem) {
    if (!mem) return;
    noteClaimWrite();
    mem.neededBoost = undefined;
    mem.amount = undefined;
    mem.paused = undefined;
    mem.requested = undefined;
    delete mem.combat;
    delete mem.boostUntil;
    delete mem.requestors;
    delete mem.preReservedFor;
    delete mem.forceFill;
    delete mem.boostEscalated;
    delete mem.boostReject;
    delete mem.boostForceLog;
}

function writeClaim(mem, next, cap) {
    if (!mem || !next) return;
    noteClaimWrite();
    mem.paused = true;
    mem.neededBoost = next.neededBoost;
    const limit = cap > 0 ? cap : mineralCap();
    mem.amount = Math.min(limit, next.amount || 0);
    mem.requested = next.requested;
    mem.boostUntil = next.boostUntil;
    if (next.combat) mem.combat = 1;
    else delete mem.combat;
    if (next.preReservedFor && next.preReservedFor.length) mem.preReservedFor = next.preReservedFor;
    else delete mem.preReservedFor;
    if (next.requestors && next.requestors.length) mem.requestors = next.requestors;
    else delete mem.requestors;
    // A reagent lab that is borrowed for a boost must not be emptied as the
    // wrong cook input. paused stays until the claim is cleared.
    if (mem.itemNeeded) {
        mem.itemNeeded = undefined;
        delete mem.spinCap;
    }
    delete mem.boostReject;
    delete mem.forceFill;
    delete mem.boostEscalated;
    delete mem.boostForceLog;
}

function release(mem, creepId, creepName, amount, abandon) {
    if (!mem) return false;
    // dropBoostReservations calls this for every lab in the room on every
    // recycle tick. A lab with no claim on it has nothing to release; the
    // writes below would leave it exactly as it is. Skipping them also keeps
    // claimVersion (and the isLocked memo) from churning on no-op calls.
    if (mem.neededBoost === undefined && mem.amount === undefined && mem.requestors === undefined
        && mem.preReservedFor === undefined && !claimResidue(mem)) return true;
    noteClaimWrite();
    mem.amount = Math.max(0, (mem.amount || 0) - (amount || 0));
    if (mem.requestors) {
        const keep = [];
        for (let i = 0; i < mem.requestors.length; i++) {
            if (mem.requestors[i] && mem.requestors[i] !== creepId) keep.push(mem.requestors[i]);
        }
        mem.requestors = keep.length ? keep : undefined;
    }
    if (mem.preReservedFor) {
        const keep = [];
        for (let i = 0; i < mem.preReservedFor.length; i++) {
            const name = mem.preReservedFor[i];
            if (name && name !== creepName) keep.push(name);
        }
        mem.preReservedFor = keep.length ? keep : undefined;
    }
    if (mem.requestors || mem.preReservedFor) return false;
    // No owners left. Leftover pooled mineral used to keep the claim
    // paused, so the last body of a waitFor wave never dropped XZH2O
    // (dojo r11). Remaining bodies are rewritten onto preReservedFor
    // before this returns; an empty owner list means everyone boosted
    // or gave up.
    clearClaim(mem);
    return true;
}

// Fields clearClaim() resets besides neededBoost/amount/requestors/preReservedFor.
// All undefined means clearClaim() would not change the record.
function claimResidue(mem) {
    return mem.paused !== undefined || mem.requested !== undefined || mem.combat !== undefined
        || mem.boostUntil !== undefined || mem.forceFill !== undefined || mem.boostEscalated !== undefined
        || mem.boostReject !== undefined || mem.boostForceLog !== undefined;
}

function refreshUntil(mem, now) {
    mem.requested = now;
    const wave = !!(mem.preReservedFor && (mem.preReservedFor.length > 1 || mem.combat));
    const until = plan.boostUntilFor(now, !!mem.combat, wave);
    if (!(mem.boostUntil > until)) mem.boostUntil = until;
}

// Drop owners that have left. Missing ids stay unless dropMissing (the
// lab manager's clean pass, and a death sweep). A future boostUntil keeps
// a claim that simply has no creep yet.
function sweep(mem, roomName, opts) {
    if (!mem || !mem.neededBoost) return 'empty';
    const dropMissing = !!(opts && opts.dropMissing);
    const now = nowTick(opts && opts.now);
    let here = false;
    let egg = false;
    let departed = false;

    if (mem.requestors) {
        const keep = [];
        for (let i = 0; i < mem.requestors.length; i++) {
            const id = mem.requestors[i];
            if (!id) continue;
            const kind = classify(creepById(id), roomName);
            if (kind === 'here') {
                here = true;
                keep.push(id);
            } else if (kind === 'departed') departed = true;
            else if (!dropMissing) keep.push(id);
        }
        mem.requestors = keep.length ? keep : undefined;
    }
    if (mem.preReservedFor) {
        const keep = [];
        for (let i = 0; i < mem.preReservedFor.length; i++) {
            const name = mem.preReservedFor[i];
            if (!name) continue;
            const kind = classify(creepByName(name), roomName);
            if (kind === 'here' || kind === 'egg') {
                if (kind === 'egg') egg = true;
                else here = true;
                keep.push(name);
            } else if (kind === 'departed') departed = true;
            else if (!dropMissing) keep.push(name);
        }
        mem.preReservedFor = keep.length ? keep : undefined;
    }

    if (here || egg) {
        if (opts && opts.refresh) refreshUntil(mem, now);
        return 'keep';
    }
    if (departed) {
        clearClaim(mem);
        return 'clear';
    }
    if (dropMissing && plan.claimExpired({
        neededBoost: mem.neededBoost,
        boostUntil: mem.boostUntil,
        requested: mem.requested,
        amount: mem.amount,
    }, now)) {
        clearClaim(mem);
        return 'clear';
    }
    return 'keep';
}

// Lock memo: one owner walk per claim per tick. Any claim write bumps
// claimVersion, and the signature covers fields a direct write could change.
let claimVersion = 0;
const lockMemo = new WeakMap();

function noteClaimWrite() {
    claimVersion++;
}

function lockSignature(mem, roomName) {
    return claimVersion + '|' + mem.neededBoost + '|' + roomName + '|'
        + (mem.requestors ? mem.requestors.join(',') : '') + '|'
        + (mem.preReservedFor ? mem.preReservedFor.join(',') : '');
}

function computeLocked(mem, roomName) {
    if (!mem || !mem.neededBoost) return false;
    const ids = mem.requestors;
    if (ids) {
        for (let i = 0; i < ids.length; i++) {
            if (classify(creepById(ids[i]), roomName) === 'here') return true;
        }
    }
    const names = mem.preReservedFor;
    if (names) {
        for (let i = 0; i < names.length; i++) {
            const kind = classify(creepByName(names[i]), roomName);
            if (kind === 'here' || kind === 'egg') return true;
        }
    }
    return false;
}

function isLocked(mem, roomName) {
    if (!mem || !mem.neededBoost) return false;
    const tick = nowTick();
    const sig = lockSignature(mem, roomName);
    const hit = lockMemo.get(mem);
    if (hit && hit.t === tick && hit.sig === sig) return hit.v;
    const v = computeLocked(mem, roomName);
    lockMemo.set(mem, {t: tick, sig: sig, v: v});
    return v;
}

// Death cleanup. Only claims that named one of these creeps are touched,
// then requestor ids that no longer resolve are dropped with them.
function forgetCreeps(names) {
    if (!names || !names.length) return 0;
    noteClaimWrite();
    if (typeof Game === 'undefined' || !Game.rooms) return 0;
    const dead = Object.create(null);
    for (let i = 0; i < names.length; i++) if (names[i]) dead[names[i]] = 1;
    const rooms = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let cleared = 0;
    for (let r = 0; r < rooms.length; r++) {
        const room = Game.rooms[rooms[r]];
        const bag = room && room.memory && room.memory._structureMemory;
        if (!bag) continue;
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            const mem = lab && bag[lab.id];
            if (!mem || !mem.neededBoost || !mem.preReservedFor) continue;
            let named = false;
            const keep = [];
            for (let n = 0; n < mem.preReservedFor.length; n++) {
                const name = mem.preReservedFor[n];
                if (dead[name]) named = true;
                else if (name) keep.push(name);
            }
            if (!named) continue;
            mem.preReservedFor = keep.length ? keep : undefined;
            if (mem.requestors) {
                const ids = [];
                for (let q = 0; q < mem.requestors.length; q++) {
                    const id = mem.requestors[q];
                    if (id && creepById(id)) ids.push(id);
                }
                mem.requestors = ids.length ? ids : undefined;
            }
            if (!mem.requestors && !mem.preReservedFor) {
                clearClaim(mem);
                cleared++;
            }
        }
    }
    return cleared;
}

function bodyPartCount(creep, part) {
    if (!creep || !part) return 0;
    const body = creep.body;
    if (!body || !body.length) return 0;
    let n = 0;
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        const type = p && (p.type || p);
        if (type === part) n++;
    }
    return n;
}

function ownerDose(creep, resource) {
    const mem = (creep && creep.memory) || {};
    const req = mem.boosts && mem.boosts.requestedBoosts;
    if (req) {
        const row = req[resource];
        if (row && row.amount > 0) return row.amount;
        for (const key in req) {
            const other = req[key];
            if (other && other.boost === resource && other.amount > 0) return other.amount;
        }
    }
    const part = PART_OF[resource];
    const n = bodyPartCount(creep, part);
    if (n > 0) return n * ((typeof LAB_BOOST_MINERAL === 'number' && LAB_BOOST_MINERAL) || 30);
    const nb = mem.neededBoosts;
    if (nb && nb.boost === resource && nb.amount > 0) return nb.amount;
    return 0;
}

function ownerStillNeeds(creep, resource) {
    if (!creep || creep.egg) return false;
    const mem = creep.memory || {};
    const has = mem.hasBoosted;
    if (has && has.indexOf(resource) >= 0) return false;
    const part = PART_OF[resource];
    if (part && creep.body && creep.body.length && bodyPartCount(creep, part) === 0) return false;
    return true;
}

function ownerAge(creep, mem) {
    const m = (creep && creep.memory) || {};
    if (m._eb > 0) return m._eb;
    if (creep && creep.ticksToLive > 0) {
        const life = (typeof CREEP_LIFE_TIME === 'number' && CREEP_LIFE_TIME) || 1500;
        return nowTick() - (life - creep.ticksToLive);
    }
    if (mem && mem.requested > 0) return mem.requested;
    return nowTick();
}

function ownerPri(creep, resource) {
    if (!creep) return 2;
    if (creep.egg) return 2;
    if (!ownerStillNeeds(creep, resource)) return 2;
    if (creep.spawning) return 1;
    return 0;
}

function visitClaimOwners(mem, fn) {
    const seen = {};
    const names = mem.preReservedFor;
    if (names) {
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (!name || seen['n:' + name]) continue;
            seen['n:' + name] = 1;
            fn(creepByName(name), name);
        }
    }
    const ids = mem.requestors;
    if (ids) {
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (!id || seen['i:' + id]) continue;
            const creep = creepById(id);
            const name = creep && creep.name;
            if (name && seen['n:' + name]) continue;
            seen['i:' + id] = 1;
            if (name) seen['n:' + name] = 1;
            fn(creep, name || id);
        }
    }
}

// 0: a spawned body still owes this mineral. 1: still spawning. 2: egg or
// already boosted. forceFill stays -1 only while a live body still needs it,
// so a leftover fill flag cannot beat a waiting claim. Age is the oldest
// live (then spawning) owner's spawn tick.
function claimHaulState(mem) {
    if (!mem || !mem.neededBoost) return {pri: 99, age: Infinity, cap: 0};
    const resource = mem.neededBoost;
    let pri = 2;
    let age = Infinity;
    let liveNeed = 0;
    let spawnNeed = 0;
    let liveKnown = true;
    let spawnKnown = true;
    visitClaimOwners(mem, (creep) => {
        const ownerPriNow = ownerPri(creep, resource);
        if (ownerPriNow > pri) return;
        const dose = ownerDose(creep, resource);
        const born = ownerAge(creep, mem);
        if (ownerPriNow < pri) {
            pri = ownerPriNow;
            age = born;
        } else if (born < age) age = born;
        if (ownerPriNow === 0) {
            if (dose > 0) liveNeed += dose;
            else liveKnown = false;
        } else if (ownerPriNow === 1) {
            if (dose > 0) spawnNeed += dose;
            else spawnKnown = false;
        }
    });
    if (age === Infinity && mem.requested > 0) age = mem.requested;
    if (mem.forceFill && pri === 0) pri = -1;
    const filled = fillAmount(mem);
    let cap = filled;
    if (pri <= 0) cap = liveKnown && liveNeed > 0 ? liveNeed : filled;
    else if (pri === 1) cap = spawnKnown && spawnNeed > 0 ? spawnNeed : filled;
    return {pri: pri, age: age, cap: cap};
}

function rank(mem) {
    return claimHaulState(mem).pri;
}

function fillAmount(mem) {
    if (mem && mem.amount > 0) return mem.amount;
    return (typeof LAB_BOOST_MINERAL === 'number' && LAB_BOOST_MINERAL) || 30;
}

// One walk. Wrong mineral first, then the oldest live claim (a spawned body
// that still needs this mineral). Unspawned or already-boosted owners do not
// outrank that, and the haul is capped at what those live owners still need.
// Same age still prefers the larger shortfall. Then energy.
// Largest-shortfall-first used to fill a 1250 pre-reserve for a body that had
// not spawned yet while a 300 dose sat empty (dojo SB-24 r15 s3/s8).
// A lab the engine already refused (boostReject) is not hauled again while
// its capacity is only assumed.
function planHaul(labs, roomName) {
    const list = labs || [];
    let empty = null;
    let emptyPri = 99;
    let emptyAge = Infinity;
    let mineral = null;
    let mineralPri = 99;
    let mineralAge = Infinity;
    let mineralShort = 0;
    let energy = null;
    let energyPri = 99;
    let energyAge = Infinity;
    for (let i = 0; i < list.length; i++) {
        const lab = list[i];
        if (!lab) continue;
        const mem = labRecord(lab);
        if (!mem || !mem.neededBoost) continue;
        sweep(mem, roomName, {dropMissing: false});
        if (!mem.neededBoost) continue;
        const state = claimHaulState(mem);
        const pri = state.pri;
        const age = state.age;
        if (lab.mineralType && lab.mineralType !== mem.neededBoost) {
            const amount = (lab.store && lab.store[lab.mineralType]) || 0;
            if (amount > 0 && (pri < emptyPri || (pri === emptyPri && age < emptyAge))) {
                emptyPri = pri;
                emptyAge = age;
                empty = {kind: 'empty', id: lab.id, resource: lab.mineralType, amount: amount};
            }
            continue;
        }
        const need = fillAmount(mem);
        const have = (lab.store && lab.store[mem.neededBoost]) || 0;
        if (have < need) {
            const slot = mineralSlot(lab, mem.neededBoost);
            const rejected = mem.boostReject && slot.assumed;
            if (!rejected && slot.free > 0) {
                const short = need - have;
                if (pri < mineralPri || (pri === mineralPri && (age < mineralAge
                    || (age === mineralAge && short > mineralShort)))) {
                    mineralPri = pri;
                    mineralAge = age;
                    mineralShort = short;
                    const want = state.cap > 0 ? Math.min(short, state.cap) : short;
                    mineral = {
                        kind: 'mineral',
                        id: lab.id,
                        resource: mem.neededBoost,
                        amount: Math.min(want, slot.free),
                    };
                }
            }
        }
        const energyHave = (lab.store && lab.store[energyName()]) || 0;
        const energyGoal = energyNeed(lab, mem);
        if (energyHave < energyGoal && (pri < energyPri || (pri === energyPri && age < energyAge))) {
            const energyFree = lab.store && lab.store.getFreeCapacity && lab.store.getFreeCapacity(energyName());
            if (energyFree > 0) {
                energyPri = pri;
                energyAge = age;
                energy = {
                    kind: 'energy',
                    id: lab.id,
                    resource: energyName(),
                    amount: Math.min(energyGoal - energyHave, energyFree),
                };
            }
        }
    }
    return {empty: empty, mineral: mineral, energy: energy};
}

// Required boosts are already on the creep. Optional entries that are
// still not in a ready lab are dropped once the wait (capped by TTL) ends.
// Same lab, one creep at a time. A mate already on the tile who still
// needs the dose goes first. Everyone else waits at range 2.
function boostQueueWait(view) {
    if (!view || view.range <= 1) return false;
    const mates = view.mates || [];
    for (let i = 0; i < mates.length; i++) {
        const mate = mates[i];
        if (mate && mate.needsLab && !mate.done && mate.adjacent) return true;
    }
    return false;
}

// Finished booster standing on a pad a squadmate still has to use.
// The wait ring is Chebyshev 2, not only the adjacent stand — a body
// parked there still walls in the next dose (dojo SB-24 r15/r16).
function shouldVacatePad(view) {
    if (!view || !view.done) return false;
    if (!view.mateNeeds && !view.incoming) return false;
    if (view.range != null) return view.range > 0 && view.range <= 2;
    return !!view.adjacent;
}

// Required boost still in the room: extend the stall once. Recycle only
// when the mineral is gone, or the one extension has also run out.
function stallAction(view) {
    if (!view || !view.stalled) return 'wait';
    if (!view.mineralInRoom) return 'recycle';
    if (!view.extended) return 'extend';
    const bound = view.bound > 0 ? view.bound : 300;
    if ((view.age || 0) < bound) return 'wait';
    return 'recycle';
}

// After a give-up, optional entries are not requested again. MOVE is
// optional unless the squad marked that part required.
function nextPlanAction(view) {
    const requested = (view && view.requested) || [];
    let required = 0;
    for (let i = 0; i < requested.length; i++) {
        if (requested[i] && !requested[i].optional) required++;
    }
    if (view && view.released) return {action: required ? 'keep' : 'finish'};
    if (!requested.length) return {action: 'reopen'};
    return {action: 'keep'};
}

function optionalRelease(view) {
    const out = {drop: [], optionalUntil: view && view.optionalUntil, log: false};
    if (!view || !view.requiredDone) return out;
    const now = nowTick(view.now);
    const ttl = view.ttl > 0 ? view.ttl : 0;
    if (!(out.optionalUntil > 0)) out.optionalUntil = now + Math.min(OPTIONAL_WAIT, Math.max(0, ttl - LEAVE_TTL));
    if (now < out.optionalUntil) return out;
    const entries = view.entries || [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || !entry.optional || entry.covered || entry.ready) continue;
        out.drop.push(entry.key);
    }
    out.log = out.drop.length > 0 && !view.logged;
    return out;
}

// 100 ticks short, with stock somewhere: move to a lab that already holds
// it, or force the haul. An optional claim past its give-up is dropped.
// A required claim is never dropped here.
function watchdog(view) {
    const wait = {action: 'wait', log: false};
    if (!view) return wait;
    const now = nowTick(view.now);
    if (view.optional && view.requiredDone && view.optionalUntil > 0 && now >= view.optionalUntil && !view.ready) {
        return {action: 'drop', log: !view.logged};
    }
    const stalled = plan.boostFillStalled({
        have: view.have,
        need: view.need,
        since: view.since,
        stock: view.stock,
        escalated: view.escalated,
    }, now);
    if (!stalled) return wait;
    if (view.holder) return {action: 'repick', log: !view.logged};
    return {action: 'force', log: !view.logged};
}

// T3 each body part asks for. Heal and tough size the creep, so a wave
// is not queued when those two are neither here nor in another room.
// Work, ranged, attack, and move are dropped from the required set and
// cooked for the next wave when nothing can deliver them in time.
const PART_T3 = {
    tough: 'XGHO2',
    heal: 'XLHO2',
    attack: 'XUH2O',
    ranged_attack: 'XKHO2',
    work: 'XZH2O',
    move: 'XZHO2',
};
const CORE_PART = {tough: 1, heal: 1};
// Heal and tough are core at every tier the siege boost model can pick (T3, T2, T1).
// A lower tier left off this list was relaxed out of the hold as optional, which left
// an empty need that read as covered and queued a body that could not be built.
const CORE_RES = {XGHO2: 1, XLHO2: 1, GHO2: 1, LHO2: 1, GO: 1, LO: 1};
const DOSE = 30;

function remember(list, value, seen) {
    if (!value || seen[value]) return;
    seen[value] = 1;
    list.push(value);
}

// members: [{name, parts: {tough: n, heal: n, work: n, ...}}]
// stockOf(resource) -> {room, empire}. empire is every other room.
// queue is false when a heal or tough dose cannot be shipped or is not
// already in the room. Anything else missing becomes optional and is
// listed on produce so a lab starts it. ship stays required.
function planWaveSupply(members, stockOf) {
    const out = [];
    const produce = [];
    const ship = [];
    const demoted = [];
    const seenProduce = {};
    const seenShip = {};
    let queue = true;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const member = list[i] || {};
        const parts = member.parts || {};
        const boosts = [];
        const keys = Object.keys(parts);
        for (let p = 0; p < keys.length; p++) {
            const part = keys[p];
            const count = parts[part] || 0;
            if (!(count > 0)) continue;
            const resource = PART_T3[part];
            if (!resource) continue;
            const amount = count * DOSE;
            const stock = stockOf ? (stockOf(resource) || {}) : {};
            const room = stock.room || 0;
            const empire = stock.empire || 0;
            let supply = 'room';
            let required = true;
            if (room >= amount) supply = 'room';
            else if (room + empire >= amount) {
                supply = 'ship';
                remember(ship, resource, seenShip);
            } else if (CORE_PART[part]) {
                supply = 'produce';
                queue = false;
                remember(produce, resource, seenProduce);
            } else {
                supply = 'optional';
                required = false;
                demoted.push({name: member.name || '', part: part, resource: resource});
                remember(produce, resource, seenProduce);
            }
            boosts.push({
                part: part,
                resource: resource,
                amount: amount,
                required: required,
                supply: supply,
            });
        }
        out.push({name: member.name || '', boosts: boosts});
    }
    return {queue: queue, members: out, produce: produce, ship: ship, demoted: demoted};
}

// need is the hold bag. A non-core mineral nobody has is removed and
// returned on produce. One the empire has stays, and queue stays false
// until this room holds it. Core minerals are never removed.
function relaxHold(need, stockOf) {
    const next = {};
    const produce = [];
    const src = need || {};
    let dropped = false;
    for (const res in src) {
        if (!(src[res] > 0)) continue;
        const stock = stockOf ? (stockOf(res) || {}) : {};
        const room = stock.room || 0;
        const empire = stock.empire || 0;
        if (!CORE_RES[res] && room + empire < src[res]) {
            produce.push(res);
            dropped = true;
            continue;
        }
        next[res] = src[res];
    }
    if (!dropped) return {need: next, produce: produce, queue: false};
    let covered = true;
    for (const res in next) {
        const stock = stockOf ? (stockOf(res) || {}) : {};
        if ((stock.room || 0) < next[res]) covered = false;
    }
    return {need: next, produce: produce, queue: covered};
}

// A name that spawned after the first claim still owns that claim.
function claimOwners(existing, name) {
    const out = [];
    const seen = {};
    const src = existing || [];
    for (let i = 0; i < src.length; i++) {
        if (!src[i] || seen[src[i]]) continue;
        seen[src[i]] = 1;
        out.push(src[i]);
    }
    if (name && !seen[name]) out.push(name);
    return out;
}

// Boosting beats muster. A finished attempt does not walk back to the lab.
function shouldWalkToLab(view) {
    if (!view || view.boostAttempt) return false;
    return !!view.hasClaim;
}

// Requested boosts that are not on the body yet. boostAttempt does not
// close this: that flag used to skip the lab walk while the claim was live.
// Energy is always fine. Any other mineral is refused while the lab is
// claimed for a different boost, so an in-flight empty cannot be refilled.
function claimRejectsResource(mem, resource) {
    if (!mem || !mem.neededBoost || !resource) return false;
    const energy = energyName();
    if (resource === energy) return false;
    return resource !== mem.neededBoost;
}

function visitRange(from, row) {
    if (!from || row.x == null || row.y == null) return 0;
    return Math.max(Math.abs(from.x - row.x), Math.abs(from.y - row.y));
}

// One short tour: every reserved lab that already holds its mineral is a
// stop; the nearest of those is next. A lab whose mineral is not there is
// not visited while any ready lab is pending (dojo SB-24 r15 s8: XZH2O was
// in 37,31 from t400 but the body waited on other claims and applied it
// 26 ticks after XGHO2/XZHO2). Untaken ready beats a mate already on a
// ready lab. No positions keeps the old first-ready order.
function pickBoostVisit(view) {
    const req = (view && view.requested) || [];
    const has = (view && view.has) || [];
    const from = view && view.from;
    let best = null;
    let bestTaken = 2;
    let bestRange = Infinity;
    let fallback = null;
    for (let i = 0; i < req.length; i++) {
        const row = req[i];
        if (!row || (row.boost && has.indexOf(row.boost) >= 0)) continue;
        if (row.ready) {
            const taken = row.taken ? 1 : 0;
            const range = visitRange(from, row);
            if (taken < bestTaken || (taken === bestTaken && range < bestRange)) {
                bestTaken = taken;
                bestRange = range;
                best = row;
            }
            continue;
        }
        if (!fallback) fallback = row;
    }
    return best || fallback;
}

function boostMoveTarget(view) {
    const row = pickBoostVisit(view);
    if (!row) return null;
    return row.labId || row.key || null;
}

function familyTiers(partOrResource) {
    const use = typeof BOOST_USE !== 'undefined' ? BOOST_USE : null;
    if (!use || !partOrResource) return null;
    if (use[partOrResource]) return use[partOrResource];
    for (const key in use) {
        const tiers = use[key];
        if (tiers && tiers.indexOf(partOrResource) >= 0) return tiers;
    }
    return null;
}

const PART_OF = {
    XZH2O: 'work', ZH2O: 'work', ZH: 'work',
    XGHO2: 'tough', GHO2: 'tough', GO: 'tough',
    XLHO2: 'heal', LHO2: 'heal', LO: 'heal',
    XZHO2: 'move', ZHO2: 'move', ZO: 'move',
    XKHO2: 'ranged_attack', KHO2: 'ranged_attack', KO: 'ranged_attack',
    XUH2O: 'attack', UH2O: 'attack', UH: 'attack',
};

// True while this body still owes `resource`. A healer with no WORK does
// not keep an XZH2O claim, and a dismantler that already landed the boost
// (hasBoosted, or the part is boosted on the body) does not either.
function stillNeedsBoost(view) {
    if (!view || !view.resource) return false;
    const resource = view.resource;
    const part = view.part || PART_OF[resource];
    const demoted = view.demoted || [];
    if (part && demoted.indexOf(part) >= 0) return false;
    const has = view.hasBoosted || [];
    if (has.indexOf(resource) >= 0) return false;
    const tiers = familyTiers(part) || familyTiers(resource);
    if (tiers) {
        for (let i = 0; i < tiers.length; i++) if (has.indexOf(tiers[i]) >= 0) return false;
    }
    if (part && view.boostedParts && view.boostedParts[part]) return false;
    if (view.optionalReleased && optionalBoostPart(part)) return false;
    const counts = view.counts;
    if (part && counts && (counts[part] || 0) === 0) return false;
    const body = view.body;
    if (part && body && body.length) {
        let unboosted = 0;
        for (let i = 0; i < body.length; i++) {
            const p = body[i];
            if (!p) continue;
            const type = p.type || p;
            if (type !== part) continue;
            if (!p.boost) unboosted++;
        }
        if (!unboosted) return false;
        return true;
    }
    const req = view.requested;
    if (req) {
        for (const key in req) {
            const row = req[key];
            if ((row && row.boost) === resource || key === resource) {
                if (part && counts && (counts[part] || 0) === 0) return false;
                return true;
            }
        }
    }
    if (part && counts && (counts[part] || 0) > 0) return true;
    return false;
}

// After a body boosts or gives up: keep the claim only for names that
// still need this mineral. remain 0 (or no such names) clears it, even
// when pooled amount or healer names are still on the record.
function settleClaim(mem, view) {
    if (!mem) return false;
    const remain = (view && view.remain) || 0;
    const next = (view && view.nextNames) || [];
    if (remain > 0 && next.length) {
        noteClaimWrite();
        if (view.resource) mem.neededBoost = view.resource;
        if (view.amount != null) mem.amount = view.amount;
        mem.paused = true;
        mem.forceFill = true;
        mem.preReservedFor = next.slice();
        return true;
    }
    // Eggs still incoming need the pooled mineral. remain 0 with only
    // live names used to empty the lab before the last WORK body spawned (r12).
    if (view && view.incoming) return true;
    clearClaim(mem);
    return false;
}

function pinCovered(mem, resource, part, boosted) {
    if (!resource) return true;
    if (part && boosted && boosted[part]) return true;
    const has = mem && mem.hasBoosted;
    if (has && has.indexOf(resource) >= 0) return true;
    const tiers = familyTiers(part) || familyTiers(resource);
    if (has && tiers) {
        for (let i = 0; i < tiers.length; i++) if (has.indexOf(tiers[i]) >= 0) return true;
    }
    return false;
}

function partCount(counts, part) {
    if (!counts || !part) return -1;
    return counts[part] || 0;
}

const BOOSTABLE_PARTS = ['heal', 'tough', 'move', 'work', 'ranged_attack', 'attack', 'carry'];

// Live body: every boostable part type this creep carries already has a boost.
function allBoostableBoosted(counts, boosted) {
    if (!counts || !boosted) return false;
    for (let i = 0; i < BOOSTABLE_PARTS.length; i++) {
        const part = BOOSTABLE_PARTS[i];
        if ((counts[part] || 0) > 0 && !boosted[part]) return false;
    }
    return true;
}

// MOVE/RA/ATTACK are opportunistic on a siege. Heal, tough, and work are not.
function optionalBoostPart(part) {
    return part === 'move' || part === 'ranged_attack' || part === 'attack';
}

// Pins for parts this body does not carry are not its plan. A resource
// already in hasBoosted is done. A lower-tier compound of the same family,
// or the part already boosted on the live body, also closes the pin.
// optionalBoostReleased closes pinned MOVE. requiredOnly skips opportunistic
// MOVE/RA so a forming squad is not recycled for a missing optional boost
// (dojo SB-24 seeds 7-9).
function boostGaps(mem, counts, requiredOnly, boosted) {
    const missing = [];
    if (!mem) return missing;
    const nb = mem.neededBoosts;
    const demoted = (mem.misc && mem.misc.demotedBoosts) || [];
    const skip = (part) => {
        if (!part) return false;
        if (demoted.indexOf(part) >= 0) return true;
        const n = partCount(counts, part);
        return n === 0;
    };
    const chainOpen = (part, tiers, label) => {
        if (skip(part) || partCount(counts, part) <= 0) return;
        if (boosted && boosted[part]) return;
        const has = mem.hasBoosted || [];
        for (let i = 0; i < tiers.length; i++) if (has.indexOf(tiers[i]) >= 0) return;
        if (missing.indexOf(label) < 0) missing.push(label);
    };
    if (nb) {
        if (nb.boost && nb.boostPart !== 'ranged_attack' && nb.boostPart !== 'move' && nb.boostPart !== 'attack'
            && !skip(nb.boostPart) && !pinCovered(mem, nb.boost, nb.boostPart, boosted)) {
            missing.push(nb.boost);
        }
        if (nb.toughBoost && !skip('tough') && !pinCovered(mem, nb.toughBoost, 'tough', boosted)) missing.push(nb.toughBoost);
        if (nb.moveBoost && !requiredOnly && !mem.optionalBoostReleased && !skip('move')
            && !pinCovered(mem, nb.moveBoost, 'move', boosted)) {
            missing.push(nb.moveBoost);
        }
    }
    const req = mem.boosts && mem.boosts.requestedBoosts;
    if (req) {
        for (const key in req) {
            const row = req[key];
            const compound = (row && row.boost) || key;
            const part = row && row.type;
            if (optionalBoostPart(part)) continue;
            if (skip(part)) continue;
            if (!pinCovered(mem, compound, part, boosted) && missing.indexOf(compound) < 0) missing.push(compound);
        }
    }
    chainOpen('heal', ['XLHO2', 'LHO2', 'LO'], 'XLHO2');
    chainOpen('work', ['XZH2O', 'ZH2O', 'ZH'], 'XZH2O');
    chainOpen('tough', ['XGHO2', 'GHO2', 'GO'], 'XGHO2');
    return missing;
}

// One answer for this creep and for a mate read on another tick.
// Satisfied pins are dropped so a leftover neededBoosts record cannot
// keep a finished body looking incomplete. boosted is an optional map of
// part types that already have a boost on the live body.
function reconcileBoosts(mem, counts, boosted) {
    if (!mem || !mem.neededBoosts) return;
    const nb = mem.neededBoosts;
    const gone = (part) => partCount(counts, part) === 0;
    const covered = (resource, part) => pinCovered(mem, resource, part, boosted) || gone(part);
    if (nb.boost && covered(nb.boost, nb.boostPart)) {
        delete nb.boost;
        delete nb.boostPart;
        delete nb.boostTier;
        delete nb.amount;
    }
    if (nb.toughBoost && covered(nb.toughBoost, 'tough')) {
        delete nb.toughBoost;
        delete nb.toughCount;
    }
    if (nb.moveBoost && (covered(nb.moveBoost, 'move') || mem.optionalBoostReleased)) {
        delete nb.moveBoost;
        delete nb.moveFactor;
    }
    if (!nb.boost && !nb.toughBoost && !nb.moveBoost) {
        // Siege pins are heal/tough/move. A dismantler carries WORK, and
        // dropping the empty pin while XZH2O is still open is the dojo
        // needed-boosts miss (r15 s8: neededBoosts=null, claim still set).
        if (counts && (counts.work || 0) > 0 && !covered('XZH2O', 'work')) {
            nb.boost = 'XZH2O';
            nb.boostPart = 'work';
            return;
        }
        mem.neededBoosts = undefined;
    } else if (allBoostableBoosted(counts, boosted)) mem.neededBoosts = undefined;
}

// Optional give-up or a recycle: close pinned MOVE so a leftover
// neededBoosts record cannot keep the squad waiting or recycle it.
function giveUpOptional(mem, counts, boosted) {
    if (!mem) return;
    mem.optionalBoostReleased = 1;
    reconcileBoosts(mem, counts, boosted);
}

function boostComplete(mem, counts, boosted) {
    if (!mem) return false;
    reconcileBoosts(mem, counts, boosted);
    return boostGaps(mem, counts, false, boosted).length === 0;
}

// Pins gone is not an exit. r12 finished the plan after reconcile dropped
// a heal pin the dismantler never carried, then left with 0 boosted parts.
function shouldFinishBoosting(mem, counts, boosted) {
    if (!mem) return false;
    if (mem.boostAttempt) return true;
    if (allBoostableBoosted(counts, boosted)) return true;
    if (mem.optionalBoostReleased && counts && requiredComplete(mem, counts, boosted)) return true;
    return false;
}

function hasLabMap(mem) {
    const labs = mem && mem.boosts && mem.boosts.labs;
    if (!labs) return false;
    for (const key in labs) if (labs[key]) return true;
    return false;
}

function hasRequestedBoosts(mem) {
    const req = mem && mem.boosts && mem.boosts.requestedBoosts;
    if (!req) return false;
    for (const key in req) if (req[key]) return true;
    return false;
}

// Dojo needed-boosts is !!boosts.labs, including {}. Rows already in
// hasBoosted are leftover bookkeeping, not an open walk.
function leftoverBoostRecord(mem) {
    if (!mem || !mem.boosts) return false;
    if (mem.boosts.labs) return true;
    return hasLabMap(mem) || hasRequestedBoosts(mem);
}

// Leftover boosts.labs after the body is done (boosted, same-family, given
// up). Not stale while a required part is still unboosted — that claim still
// has to land. Recycle is the wrong answer for a stale map.
// Empty labs {} used to bail out before the body-done checks, so r17 kept
// claim=true 21 ticks after neededBoosts was already cleared.
function staleBoostClaim(mem, counts, boosted) {
    if (!mem || !mem.boosts) return false;
    if (mem.boostAttempt) return true;
    // Body-done first so leftover labs {} is stale, not an empty-map bail-out.
    if (allBoostableBoosted(counts, boosted)) return leftoverBoostRecord(mem);
    const has = mem.hasBoosted || [];
    if (has.length && shouldFinishBoosting(mem, counts, boosted)) return leftoverBoostRecord(mem);
    if (!hasLabMap(mem) && !hasRequestedBoosts(mem)) return false;
    const labs = mem.boosts.labs || {};
    const req = mem.boosts.requestedBoosts || {};
    let any = false;
    for (const key in labs) {
        if (!labs[key]) continue;
        any = true;
        const row = req[key];
        const boost = (row && row.boost) || key;
        const part = row && row.type;
        if (has.indexOf(boost) >= 0) continue;
        if (part && boosted && boosted[part]) continue;
        return false;
    }
    return any;
}

function skipBoostRecycle(mem, counts, boosted) {
    if (!mem) return false;
    if (staleBoostClaim(mem, counts, boosted)) return true;
    let hasParts = !!(mem.hasBoosted && mem.hasBoosted.length);
    if (!hasParts && boosted) {
        for (const part in boosted) if (boosted[part]) { hasParts = true; break; }
    }
    if (!hasParts) return false;
    if (shouldFinishBoosting(mem, counts, boosted)) return true;
    return requiredComplete(mem, counts, boosted);
}

function requiredComplete(mem, counts, boosted) {
    if (!mem) return false;
    reconcileBoosts(mem, counts, boosted);
    return boostGaps(mem, counts, true, boosted).length === 0;
}

// complete + the wave is fully spawned + paired → commit now.
// The 300-tick stall is only for a member that is actually missing a compound.
function formCommit(view) {
    const v = view || {};
    if (v.complete && v.live >= (v.waitFor || 0) && v.paired && !v.tierBlocked && !v.survivalFail) return 'commit';
    if (v.ttlFailed) return 'recycle';
    if (!v.complete && v.stalled && v.stallAction === 'recycle') return 'recycle';
    return 'wait';
}

// counts (part -> n on the live body) is optional. A requested or lab-mapped
// row for a part this body does not carry (healer with a leftover XZH2O row)
// is not open. Without counts the memory alone cannot tell.
function boostStillOpen(mem, counts, boostedParts) {
    if (!mem || !mem.boosts) return false;
    const has = mem.hasBoosted || [];
    const req = mem.boosts.requestedBoosts || {};
    for (const key in req) {
        const row = req[key];
        const boost = (row && (row.boost || key)) || key;
        if (has.indexOf(boost) >= 0) continue;
        const part = row && row.type;
        if (mem.optionalBoostReleased && optionalBoostPart(part)) continue;
        if (!stillNeedsBoost({
            resource: boost,
            part: part,
            hasBoosted: has,
            requested: req,
            optionalReleased: mem.optionalBoostReleased,
            counts: counts,
            boostedParts: boostedParts,
        })) continue;
        return true;
    }
    const labs = mem.boosts.labs;
    if (labs) {
        for (const key in labs) {
            if (!labs[key]) continue;
            const row = req[key];
            const boost = (row && row.boost) || key;
            if (!stillNeedsBoost({
                resource: boost,
                part: row && row.type,
                hasBoosted: has,
                requested: req,
                optionalReleased: mem.optionalBoostReleased,
                counts: counts,
                boostedParts: boostedParts,
            })) continue;
            return true;
        }
    }
    return false;
}

// Recycling used to hide a forming wave from the unassign guard. An
// unsealed waitFor body is still the wave, even if a stall marked it.
function countsAsForming(mem) {
    if (!mem) return false;
    if (mem.initialFormUp || (mem.misc && mem.misc.sealed)) return false;
    if (mem.misc && mem.misc.waitFor > 1) return true;
    const req = mem.boosts && mem.boosts.requestedBoosts;
    if (req) {
        for (const key in req) return true;
    }
    return false;
}

// The lab was reserved for the name. The creep's id has to be on it too,
// or getEntryLab drops the claim and only the leader keeps the map entry.
function adoptClaim(mem, id, name) {
    if (!mem) return false;
    noteClaimWrite();
    if (name) {
        if (!mem.preReservedFor) mem.preReservedFor = [];
        if (mem.preReservedFor.indexOf(name) < 0) mem.preReservedFor.push(name);
    }
    if (id) {
        if (!mem.requestors) mem.requestors = [];
        if (mem.requestors.indexOf(id) < 0) mem.requestors.push(id);
    }
    return true;
}

// A forming wave is not deleted on a soft cancel. A real timeout still
// aborts, and the caller logs that abort.
function abortFormingTarget(why, forming) {
    if (!forming) return 'drop';
    if (why === 'stall' || why === 'body' || why === 'losses') return 'abort';
    return 'keep';
}

// Idle-worker watchdog. A non-combat worker that holds no energy and produces
// no intent for IDLE_WORKER_TICKS ticks has its park/hold/boost-wait flags
// cleared, unless a live boost claim still names it. Those holds are requests
// that must be re-asserted each tick, so nothing can hold a creep forever.
function noteWorkerIntent(creep, produced) {
    if (!creep || !creep.memory) return 0;
    if (produced) {
        creep.memory._idleTicks = 0;
        return 0;
    }
    creep.memory._idleTicks = (creep.memory._idleTicks || 0) + 1;
    return creep.memory._idleTicks;
}

function hasLiveBoostForCreep(creep) {
    const mem = creep.memory || {};
    if (mem.boostAttempt) return true;
    if (mem.boosts && mem.boosts.labs) {
        for (const key in mem.boosts.labs) if (mem.boosts.labs[key]) return true;
    }
    return false;
}

// flags: memory keys the caller holds for parking, rampart hold, or boost wait.
// Returns true when they were cleared.
function releaseIdleHolds(creep, flags) {
    if (!creep || !creep.memory || !flags || !flags.length) return false;
    const limit = idleLimit();
    if (!((creep.memory._idleTicks || 0) >= limit)) return false;
    const store = creep.store;
    if (store && store.getUsedCapacity && store.getUsedCapacity(energyName()) > 0) return false;
    if (hasLiveBoostForCreep(creep)) return false;
    for (let i = 0; i < flags.length; i++) delete creep.memory[flags[i]];
    creep.memory._idleTicks = 0;
    delete creep.memory._idleSpot;
    return true;
}

function idleLimit() {
    return (typeof IDLE_WORKER_TICKS === 'number' && IDLE_WORKER_TICKS) || 30;
}

function holdsEnergy(creep) {
    const store = creep && creep.store;
    return !!(store && store.getUsedCapacity && store.getUsedCapacity(energyName()) > 0);
}

// Combat bodies are never released by the worker watchdog.
function isCombatBody(creep) {
    if (!creep || typeof creep.getActiveBodyparts !== 'function') return false;
    return creep.getActiveBodyparts(ATTACK) > 0
        || creep.getActiveBodyparts(RANGED_ATTACK) > 0
        || creep.getActiveBodyparts(HEAL) > 0;
}

// Fallback for callers that cannot report intent each tick: a worker with no
// energy that has not moved since the last observation is idle for as long as
// it has stood there. Moving or holding energy resets the count. A count from
// noteWorkerIntent is never lowered by this.
function observeIdleWorker(creep, now) {
    if (!creep || !creep.memory || creep.spawning || !creep.pos) return 0;
    const mem = creep.memory;
    const tick = nowTick(now);
    const spot = creep.pos.x + ',' + creep.pos.y;
    const seen = mem._idleSpot;
    if (holdsEnergy(creep) || !seen || seen.spot !== spot) {
        mem._idleSpot = {spot: spot, since: tick};
        mem._idleTicks = 0;
        return 0;
    }
    const idle = tick - seen.since;
    if (idle > (mem._idleTicks || 0)) mem._idleTicks = idle;
    return mem._idleTicks || 0;
}

// Sweep a room's non-combat workers and release their holds once idle too long.
// Skipped while the room is under attack. Returns how many were released.
function releaseIdleWorkers(room, flags, now) {
    if (!room || !room.myCreeps || !flags || !flags.length) return 0;
    if (room.memory && room.memory.dangerousAttack) return 0;
    let released = 0;
    for (let i = 0; i < room.myCreeps.length; i++) {
        const creep = room.myCreeps[i];
        if (!creep || !creep.memory || isCombatBody(creep)) continue;
        observeIdleWorker(creep, now);
        if (releaseIdleHolds(creep, flags)) released++;
    }
    return released;
}

// Non-combat workers in the room that are out of energy and past the idle limit.
function idleWorkerCount(room) {
    if (!room || !room.myCreeps) return 0;
    const limit = idleLimit();
    let n = 0;
    for (let i = 0; i < room.myCreeps.length; i++) {
        const creep = room.myCreeps[i];
        if (!creep || !creep.memory || creep.spawning) continue;
        if ((creep.memory._idleTicks || 0) < limit) continue;
        if (holdsEnergy(creep) || isCombatBody(creep)) continue;
        n++;
    }
    return n;
}

module.exports = {
    OPTIONAL_WAIT,
    LEAVE_TTL,
    mineralCap,
    mineralSlot,
    mineralFree,
    energyNeed,
    writeClaim,
    clearClaim,
    release,
    sweep,
    isLocked,
    forgetCreeps,
    planHaul,
    optionalRelease,
    nextPlanAction,
    boostQueueWait,
    shouldVacatePad,
    stallAction,
    watchdog,
    rank,
    planWaveSupply,
    relaxHold,
    claimOwners,
    shouldWalkToLab,
    abortFormingTarget,
    boostStillOpen,
    stillNeedsBoost,
    settleClaim,
    boostGaps,
    boostComplete,
    shouldFinishBoosting,
    leftoverBoostRecord,
    staleBoostClaim,
    skipBoostRecycle,
    requiredComplete,
    giveUpOptional,
    reconcileBoosts,
    allBoostableBoosted,
    formCommit,
    claimRejectsResource,
    pickBoostVisit,
    boostMoveTarget,
    countsAsForming,
    adoptClaim,
    noteWorkerIntent,
    releaseIdleHolds,
    observeIdleWorker,
    releaseIdleWorkers,
    idleWorkerCount,
};
