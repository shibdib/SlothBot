'use strict';

/*
 * One lifecycle owner for a boosted creep's neededBoosts pin, lab claims,
 * and reservations.
 *
 * open(target, opts)  - records the pins and the claim intent. Idempotent.
 * close(target, reason, opts) - the only terminal writer. Clears pins,
 *                       boosts.labs / requestedBoosts, and releases the
 *                       creep from every lab it names.
 * sweep(opts)         - closes claims whose creep is gone, finished, given
 *                       up, or left behind by a missed close.
 *
 * Lab memory is still written through module.boostClaim (writeClaim,
 * adoptClaim, release, clearClaim). No second lab-memory schema.
 */

const boostClaim = require('module.boostClaim');

const REASONS_FINISHED = ['fully-boosted'];
const REASONS_GIVE_UP = [
    'give-up-timeout',
    'give-up-missing-compound',
    'give-up-lab-lost',
];
const REASONS_GONE = ['dead', 'recycled'];
const REASONS = REASONS_FINISHED.concat(REASONS_GIVE_UP, REASONS_GONE);

const SWEEP_INTERVAL = 10;
let lastSweepTick = -Infinity;

function nowTick(opts) {
    if (opts && opts.now != null) return opts.now;
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

function creepsMap() {
    return (typeof Game !== 'undefined' && Game.creeps) || {};
}

function memoryCreeps() {
    return (typeof Memory !== 'undefined' && Memory && Memory.creeps) || {};
}

function resolveName(target) {
    if (!target) return null;
    if (typeof target === 'string') return target;
    return target.name || null;
}

function resolveMemory(target) {
    if (!target) return null;
    if (target.memory) return target.memory;
    const name = resolveName(target);
    if (name && memoryCreeps()[name]) return memoryCreeps()[name];
    return null;
}

function resolveId(target) {
    if (!target || typeof target === 'string') return null;
    return target.id || null;
}

function labsOf(room) {
    return (room && room.labs) || [];
}

function labRecord(lab) {
    if (!lab) return null;
    const bag = lab.room && lab.room.memory && lab.room.memory._structureMemory;
    const fromRoom = bag && bag[lab.id];
    if (fromRoom && (fromRoom.neededBoost || !lab.memory)) return fromRoom;
    return lab.memory || fromRoom || null;
}

function requestedKeys(mem) {
    const req = mem && mem.boosts && mem.boosts.requestedBoosts;
    return req ? Object.keys(req) : [];
}

function requiredPartsUnboosted(mem, counts) {
    if (!mem) return false;
    return boostClaim.boostGaps(mem, counts || null).length > 0;
}

// Compounds a creep was asked to boost, from its pins and requested list.
function compoundsOf(mem) {
    const out = [];
    const add = (r) => {
        if (r && out.indexOf(r) < 0) out.push(r);
    };
    const nb = mem && mem.neededBoosts;
    if (nb) {
        add(nb.boost);
        add(nb.toughBoost);
        add(nb.moveBoost);
    }
    const req = mem && mem.boosts && mem.boosts.requestedBoosts;
    if (req) {
        for (const key in req) add((req[key] && req[key].boost) || key);
    }
    return out;
}

// Lab memory records in the creep's home room (and the room it stands in).
function labsNaming(name, roomNames) {
    const out = [];
    const seen = Object.create(null);
    const rooms = roomNames || [];
    for (let r = 0; r < rooms.length; r++) {
        const room = (typeof Game !== 'undefined' && Game.rooms && Game.rooms[rooms[r]]) || null;
        const labs = labsOf(room);
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || seen[lab.id]) continue;
            const mem = labRecord(lab);
            if (!mem) continue;
            const named = (mem.preReservedFor && mem.preReservedFor.indexOf(name) >= 0)
                || (mem.requestors && mem.requestors.indexOf(name) >= 0);
            const byId = mem.requestors && mem.requestors.length && name;
            if (named || byId) {
                seen[lab.id] = 1;
                out.push({lab: lab, mem: mem});
            }
        }
    }
    return out;
}

function homeRooms(mem) {
    const out = [];
    const add = (n) => {
        if (n && out.indexOf(n) < 0) out.push(n);
    };
    if (mem) {
        add(mem.colony);
        add(mem.misc && mem.misc.formColony);
    }
    if (typeof Game !== 'undefined' && Game.rooms) {
        for (const name in Game.rooms) add(name);
    }
    return out;
}

// Requestor ids that no longer resolve are dead creeps. Drop them, and clear
// the claim when nothing else owns it any more.
function pruneDeadClaim(rec) {
    if (!rec || !rec.requestors) return;
    const live = [];
    for (let i = 0; i < rec.requestors.length; i++) {
        const id = rec.requestors[i];
        if (id && typeof Game !== 'undefined' && Game.getObjectById && Game.getObjectById(id)) live.push(id);
    }
    rec.requestors = live.length ? live : undefined;
    if (!rec.requestors && !rec.preReservedFor && rec.neededBoost) boostClaim.clearClaim(rec);
}

// Drop this creep's name and id from every lab record it touched.
function releaseFromLabs(name, id, mem, opts) {
    const rooms = homeRooms(mem);
    const entries = labsNaming(name, rooms);
    const keys = requestedKeys(mem);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const req = mem.boosts.requestedBoosts[key];
        const amount = req ? req.amount || 0 : 0;
        const labId = mem.boosts.labs && mem.boosts.labs[key];
        const lab = labId && typeof Game !== 'undefined' && Game.getObjectById
            ? Game.getObjectById(labId) : null;
        if (lab) {
            const rec = labRecord(lab);
            if (rec && rec.neededBoost) boostClaim.release(rec, id, name, amount, !!(opts && opts.abandon));
            pruneDeadClaim(rec);
        }
    }
    for (let i = 0; i < entries.length; i++) {
        const rec = entries[i].mem;
        if (!rec) continue;
        if (rec.neededBoost) boostClaim.release(rec, id, name, 0, !!(opts && opts.abandon));
        pruneDeadClaim(rec);
    }
}

// THE terminal writer. Every exit (finished, gave up, dead, recycled) comes
// through here. Pins and boosts.labs are cleared together, and the creep is
// released from every lab it named.
function close(target, reason, opts) {
    if (REASONS.indexOf(reason) < 0) {
        throw new Error('module.boostLifecycle.close: unknown reason ' + reason);
    }
    const name = resolveName(target);
    const mem = resolveMemory(target);
    const id = resolveId(target);
    const counts = opts && opts.counts;

    if (reason === 'fully-boosted' && mem && requiredPartsUnboosted(mem, counts) && !(opts && opts.force)) {
        return {closed: false, reason: reason, refused: 'required-unboosted'};
    }
    if (!mem) return {closed: false, reason: reason, refused: 'no-memory'};

    releaseFromLabs(name, id, mem, {abandon: reason !== 'fully-boosted'});

    mem.neededBoosts = undefined;
    mem.boosts = undefined;
    if (name && typeof Memory !== 'undefined' && Memory.creeps && Memory.creeps[name]
        && Memory.creeps[name] !== mem) {
        Memory.creeps[name].neededBoosts = undefined;
        Memory.creeps[name].boosts = undefined;
    }
    if (reason !== 'dead') mem.boostAttempt = true;
    if (mem.boostOpened) mem.boostOpened = undefined;
    return {closed: true, reason: reason};
}

// Record the pins and the claim intent on the creep memory. Lab reservations
// are written only through boostClaim. Idempotent for the same creep and
// compound set.
function open(target, opts) {
    const name = resolveName(target);
    const mem = resolveMemory(target) || (opts && opts.memory) || null;
    if (!mem) return {opened: false};
    const o = opts || {};
    if (o.neededBoosts) {
        const existing = mem.neededBoosts;
        const same = existing && JSON.stringify(existing) === JSON.stringify(o.neededBoosts);
        if (!same) mem.neededBoosts = Object.assign({}, o.neededBoosts);
    }
    if (mem.boostAttempt && !o.reopen) mem.boostAttempt = undefined;
    if (!mem.boostOpened) mem.boostOpened = nowTick(o);
    const compounds = compoundsOf(mem);
    if (o.lab && o.boost) {
        boostClaim.adoptClaim(o.lab.memory || labRecord(o.lab), resolveId(target), name);
    }
    return {opened: true, name: name, id: resolveId(target), compounds: compounds};
}

function labLostForCreep(mem, name) {
    const keys = requestedKeys(mem);
    for (let i = 0; i < keys.length; i++) {
        const labId = mem.boosts.labs && mem.boosts.labs[keys[i]];
        if (!labId) continue;
        const lab = typeof Game !== 'undefined' && Game.getObjectById ? Game.getObjectById(labId) : null;
        if (!lab) return true;
    }
    return false;
}

// Close claims on creeps that are gone, finished, given up, or leaked. Walks
// only creeps and labs that carry a claim. Safe to call repeatedly.
function sweep(opts) {
    const now = nowTick(opts);
    const force = !!(opts && opts.force);
    if (!force && now - lastSweepTick < SWEEP_INTERVAL) return {swept: 0, skipped: true};
    lastSweepTick = now;
    let swept = 0;

    const memCreeps = memoryCreeps();
    const live = creepsMap();
    const names = Object.keys(memCreeps);
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const mem = memCreeps[name];
        if (!mem) continue;
        const hasPins = !!(mem.neededBoosts || mem.boosts);
        if (!hasPins) continue;
        const creep = live[name];
        if (!creep) {
            close({name: name, memory: mem}, 'dead', opts);
            swept++;
            continue;
        }
        const counts = opts && opts.countsOf ? opts.countsOf(creep) : null;
        if (mem.neededBoosts && mem.hasBoosted && !requiredPartsUnboosted(mem, counts)) {
            close(creep, 'fully-boosted', {counts: counts, force: true});
            swept++;
            continue;
        }
        if (mem.boosts && !mem.neededBoosts && !requestedKeys(mem).length
            && !(mem.boosts.labs && Object.keys(mem.boosts.labs).length)) {
            mem.boosts = undefined;
            swept++;
            continue;
        }
        if (mem.boosts && labLostForCreep(mem, name)) {
            close(creep, 'give-up-lab-lost', opts);
            swept++;
        }
    }

    // Leaked lab reservations: a lab still names a creep whose memory no
    // longer has pins or boosts.
    const rooms = Object.keys((typeof Game !== 'undefined' && Game.rooms) || {});
    for (let r = 0; r < rooms.length; r++) {
        const labs = labsOf(Game.rooms[rooms[r]]);
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            const rec = labRecord(lab);
            if (!rec || !rec.neededBoost) continue;
            const names2 = (rec.preReservedFor || []).slice();
            let stillOwned = false;
            for (let n = 0; n < names2.length; n++) {
                const cm = memCreeps[names2[n]];
                if (!cm) continue;
                // A creep that exists and has not finished boosting still owns
                // its pre-reservation (a spawning wave body has no pins yet).
                if (cm.neededBoosts || cm.boosts || !cm.boostAttempt) stillOwned = true;
            }
            if (!stillOwned && names2.length) {
                boostClaim.clearClaim(rec);
                swept++;
            }
        }
    }
    return {swept: swept, skipped: false};
}

module.exports = {
    open,
    close,
    sweep,
    REASONS,
    SWEEP_INTERVAL,
    compoundsOf,
};
