 // Squad debug tracking, moved out of role.longbowSquad.js. Pure move, no behavior change.
// Bookkeeping is gated to dojoDebug / the quad trace window (see trackDbg);
// siegeSquad is resolved once via siegeShape() below, or supplied by the
// caller through cachedShape / labWaitHolds, never required per call on the hot path.

// Survives the tick. Creep objects are new every tick, so a field on the
// creep cannot remember last tick's room.
const dbgTrack = Object.create(null);

// Lazy, cached siegeSquad handle. Resolved on first use, not per call.
let siegeShapeCache = null;
function siegeShape() {
    if (!siegeShapeCache) siegeShapeCache = require('siegeSquad');
    return siegeShapeCache;
}

// Callers on the hot path pass their already-resolved siegeSquad handle as
// cachedShape, so this function never requires siegeSquad when it is supplied.
// Outside dojoDebug and the trace window it returns without touching dbgTrack.
function trackDbg(creep, labWaitHolds, cachedShape) {
    const id = (creep && (creep.id || creep.name)) || '';
    let rec = dbgTrack[id];
    if (!creep || !creep.pos || typeof Game === 'undefined') {
        if (!rec) rec = dbgTrack[id] = {intents: 0, sites: []};
        return rec;
    }
    // Gate all bookkeeping behind dojoDebug or the quad trace window.
    // Outside both, return the existing record untouched (or an unstored
    // blank record) so callers that only read rec fields (rememberSiegePos)
    // stay cheap, dbgTrack never grows, and no pos/ends/stuck state advances.
    // The role file gates before calling here as well; this keeps direct
    // callers honest too.
    if (typeof Memory === 'undefined' || Memory.dojoDebug !== true) {
        const mem = creep.memory;
        const misc = mem && mem.misc;
        const waiting = !!(misc && misc.waitFor > 1);
        const committed = !!(mem && (mem.initialFormUp || (misc && misc.sealed)));
        let commitTick = misc && misc.commitTick;
        if (commitTick == null && waiting && committed && mem.groupLeader && !mem.leader
            && typeof Game.getObjectById === 'function') {
            const leader = Game.getObjectById(mem.groupLeader);
            if (leader && leader.memory && leader.memory.misc) {
                commitTick = leader.memory.misc.commitTick;
            }
        }
        const inWindow = waiting && committed
            && !(commitTick != null && Game.time - commitTick >= 100);
        if (!inWindow) return rec || {intents: 0, sites: []};
    }
    if (!rec) rec = dbgTrack[id] = {intents: 0, sites: []};
    const now = {x: creep.pos.x, y: creep.pos.y, room: creep.pos.roomName};
    if (rec.tick !== Game.time) {
        const shape = cachedShape || siegeShape();
        // now is last tick's end position. Compare the move to that, not to
        // the sample from two ticks ago.
        rec.moved = shape.posChanged(rec.pos, now);
        rec.ends = rec.ends || [];
        rec.ends.push(now);
        if (rec.ends.length > 4) rec.ends.shift();
        rec.stuck = null;
        const swung = shape.oscillateFault(rec.ends);
        if (swung) {
            rec.stuck = {
                oscillate: true,
                caller: rec.issuedCaller || rec.prevCaller || rec.path || rec.via || '',
                tile: rec.tile || '',
                path: rec.issuedCaller || rec.prevCaller || rec.path || '',
                via: rec.via || '',
            };
            rec.stuckStreak = 0;
        } else if (rec.labWait && (labWaitHolds ? labWaitHolds(rec, creep) : shape.boostsPending(creep.memory))) {
            rec.stuckStreak = 0;
        } else if (rec.hadMove && rec.lastRc === 0 && !(rec.lastFat > 0) && rec.pos && !shape.posChanged(rec.pos, now)) {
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
        rec.prevCaller = rec.issuedCaller || '';
        rec.issuedCaller = '';
        rec.pos = now;
        rec.tick = Game.time;
        rec.intents = 0;
        rec.sites = [];
        rec.hadMove = false;
        rec.labWait = false;
    }
    return rec;
}

module.exports = {dbgTrack, trackDbg};
