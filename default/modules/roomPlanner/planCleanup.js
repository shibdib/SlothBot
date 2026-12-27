/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Tick-path room hygiene only (A2).
 * Hostile-structure scrub + stale link memory ids.
 * Placement (economy / ramparts / layout) lives in plan* act + siteBudget.
 */

const {safeStructureOwner} = require('planUtils');

/**
 * Clear controller/hub link memory when the object is gone.
 * @param {Room} room
 */
function clearStaleLinkMemory(room) {
    if (!room || !room.memory) return;
    if (room.memory.controllerLink && !Game.getObjectById(room.memory.controllerLink)) {
        room.memory.controllerLink = undefined;
    }
    if (room.memory.hubLink && !Game.getObjectById(room.memory.hubLink)) {
        room.memory.hubLink = undefined;
    }
    if (room.memory.batteryLink && !Game.getObjectById(room.memory.batteryLink)) {
        room.memory.batteryLink = undefined;
    }
    const squares = room.memory.squareLinks;
    if (squares && squares.length) {
        const live = [];
        for (let i = 0; i < squares.length; i++) {
            if (Game.getObjectById(squares[i])) live.push(squares[i]);
        }
        room.memory.squareLinks = live.length ? live : undefined;
        if (!room.memory.batteryLink && live.length) room.memory.batteryLink = live[0];
    }
}

/**
 * @param {Structure} structure
 * @param {Room} room
 * @returns {boolean}
 */
function isBadStructure(structure, room) {
    const owner = safeStructureOwner(structure);
    if (!owner) return false;
    // Loot first: a hostile store that still holds resources is drained by
    // drones/haulers (hostileLootTargets) and destroyed there once empty.
    if (owner !== MY_USERNAME && structure.store && structure.store.getUsedCapacity() > 0) return false;
    const level = room.controller && room.controller.level;
    if (level >= 6) {
        return owner !== MY_USERNAME;
    }
    if (level >= 4) {
        return owner !== MY_USERNAME && structure.structureType !== STRUCTURE_TERMINAL;
    }
    return false;
}

/**
 * Destroy hostile structures (same gates as former planAuxiliary).
 * @param {Room} room
 * @returns {number} destroyed count
 */
function removeBadStructures(room) {
    if (!room) return 0;
    let removed = 0;
    const structures = room.structures || [];
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        if (!isBadStructure(s, room)) continue;
        try {
            if (s.destroy && require('planRoads').mayRemoveBuilt(room, s, 'hostile') && s.destroy() === OK) removed++;
        } catch (e) { /* ignore */
        }
    }
    return removed;
}

/**
 * Opportunistic hostile scrub (10% of calls — parity with V1 aux).
 * @param {Room} room
 * @param {{force?: boolean}} [options]
 * @returns {{scrubbed: number, linksCleared: boolean}}
 */
function performCleanup(room, options) {
    const opts = options || {};
    clearStaleLinkMemory(room);
    let scrubbed = 0;
    if (opts.force || (!(typeof Memory !== 'undefined' && Memory.constructionCheck)
        && Math.random() > 0.9)) {
        scrubbed = removeBadStructures(room);
    }
    return {scrubbed, linksCleared: true};
}

/**
 * Gameplay sweep for stranded remote construction sites. A site is removed
 * only when its room is stranded (per isStranded) and its progress has not
 * changed since the previous pass, so an actively built site is never removed.
 * Only rooms with vision are swept.
 * @param {(roomName: string) => boolean} isStranded
 * @param {number} now
 * @returns {number} removed count
 */
function sweepStrandedRemoteSites(isStranded, now) {
    if (typeof Game === 'undefined' || !Game.constructionSites || typeof isStranded !== 'function') return 0;
    const prevAll = (typeof Memory !== 'undefined' && Memory._siteSweep) || {};
    const next = {};
    let removed = 0;
    for (const id in Game.constructionSites) {
        const site = Game.constructionSites[id];
        if (!site || !site.pos) continue;
        const roomName = site.pos.roomName;
        if (!Game.rooms[roomName] || !isStranded(roomName)) continue;
        const progress = site.progress || 0;
        const prev = prevAll[id];
        if (prev && prev.p === progress) {
            try {
                if (site.remove() === OK) {
                    removed++;
                    continue;
                }
            } catch (e) { /* ignore */
            }
        }
        next[id] = {p: progress, t: now};
    }
    if (typeof Memory !== 'undefined') {
        if (Object.keys(next).length) Memory._siteSweep = next;
        else delete Memory._siteSweep;
    }
    return removed;
}

/**
 * Full tick hygiene pass used by the orchestrator AUXILIARY phase.
 * @param {Room} room
 * @param {{force?: boolean}} [options]
 */
function roomHygiene(room, options) {
    return performCleanup(room, options);
}

const REAP_INTERVAL = 100;
const REAP_STALL_TICKS = 1500;
let reapTick = -REAP_INTERVAL;

/**
 * True for any room we do not own: not in MY_ROOMS and not a visible room we control.
 * Unseen rooms count, since Game.constructionSites includes them.
 */
function isNonOwnedRemoteRoom(roomName) {
    if (!roomName) return false;
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.indexOf(roomName) !== -1) return false;
    const room = Game.rooms[roomName];
    if (room && room.controller && room.controller.my) return false;
    return true;
}

/**
 * Remove our own construction sites in non-owned remote rooms whose total
 * progress and site count have not changed for REAP_STALL_TICKS. The stall
 * clock is kept per room in Memory so global resets do not restart it.
 * Runs at most every REAP_INTERVAL ticks. A room's clock resets when any of
 * its sites gains progress or a site is added.
 *
 * Parked rooms (remoteBudget floor verdict): builder dispatch already
 * refuses parked rooms and ensureSourceContainerSite refuses new source
 * pads there, so a 0-progress container/road site in a parked room is
 * stranded -- no builder will ever come while parked. Remove those
 * infrastructure sites on the next reap pass instead of waiting out the
 * full stall window (which left E34S16 construction frozen for hours).
 * Progressed sites and non-infrastructure sites are not fast-removed;
 * they keep the existing stall policy, so invested energy is not wasted
 * and unrelated sites are not swept up by the parked fast-path.
 *
 * CPU: this pass runs at most once per REAP_INTERVAL ticks, loads
 * remoteBudget once per pass, and caches the floorParked verdict per
 * room per pass -- never per site and never per tick. That avoids the
 * hot-path cost of per-creep floorParked checks in the builder role.
 * Because removal is throttled and placement is already parked-guarded,
 * a stray placement in a parked room can only be reaped once per pass,
 * so cleanup cannot churn against placement every tick.
 * @returns {number} removed count
 */
function reapParkedRemoteSites() {
    if (typeof Game === 'undefined' || !Game.constructionSites || typeof Memory === 'undefined') return 0;
    if (Game.time - reapTick < REAP_INTERVAL) return 0;
    reapTick = Game.time;
    const prev = Memory._reapStall || {};
    const rooms = Object.create(null);
    for (const id in Game.constructionSites) {
        const site = Game.constructionSites[id];
        if (!site || !site.pos || !site.my) continue;
        const roomName = site.pos.roomName;
        if (!isNonOwnedRemoteRoom(roomName)) continue;
        const r = rooms[roomName] || (rooms[roomName] = {p: 0, n: 0, ids: []});
        r.p += site.progress || 0;
        r.n++;
        r.ids.push(id);
    }
    // Parked verdicts: one require and at most one floorParked call per
    // distinct room per pass (see CPU note above). Any failure to load
    // remoteBudget means "not parked" -- fall back to stall-only reaping.
    let remoteBudget = null;
    try {
        remoteBudget = require('remoteBudget');
    } catch (e) { /* not available in this context */ }
    const parkedByRoom = Object.create(null);
    const isParkedRoom = (roomName) => {
        if (parkedByRoom[roomName] !== undefined) return parkedByRoom[roomName];
        let parked = false;
        if (remoteBudget && typeof remoteBudget.floorParked === 'function') {
            try {
                parked = !!remoteBudget.floorParked(roomName);
            } catch (e) { /* ignore */ }
        }
        parkedByRoom[roomName] = parked;
        return parked;
    };
    const containerType = typeof STRUCTURE_CONTAINER !== 'undefined' ? STRUCTURE_CONTAINER : 'container';
    const roadType = typeof STRUCTURE_ROAD !== 'undefined' ? STRUCTURE_ROAD : 'road';
    const next = {};
    let removed = 0;
    const removeSites = (ids) => {
        for (let i = 0; i < ids.length; i++) {
            const site = Game.constructionSites[ids[i]];
            try {
                if (site && site.remove() === OK) removed++;
            } catch (e) { /* no vision or already gone */ }
        }
    };
    for (const roomName in rooms) {
        const r = rooms[roomName];
        if (isParkedRoom(roomName)) {
            const remainingIds = [];
            let remainingP = 0;
            for (let i = 0; i < r.ids.length; i++) {
                const site = Game.constructionSites[r.ids[i]];
                if (!site) continue;
                // Real sites always carry structureType; a missing one
                // (test doubles) is treated as remote infrastructure.
                const infra = !site.structureType
                    || site.structureType === containerType
                    || site.structureType === roadType;
                if (infra && !(site.progress > 0)) {
                    try {
                        if (site.remove() === OK) {
                            removed++;
                            continue;
                        }
                    } catch (e) { /* no vision or already gone */ }
                }
                remainingIds.push(r.ids[i]);
                remainingP += site.progress || 0;
            }
            if (!remainingIds.length) continue;
            // Remaining (progressed / non-infrastructure) sites keep the
            // stall policy, tracked against the post-fast-path totals so
            // their clock still advances on later passes while parked.
            const beforeParked = prev[roomName];
            const movedParked = !beforeParked
                || beforeParked.p !== remainingP
                || beforeParked.n !== remainingIds.length;
            const sinceParked = movedParked ? Game.time : beforeParked.t;
            if (!movedParked && Game.time - sinceParked >= REAP_STALL_TICKS) {
                removeSites(remainingIds);
                continue;
            }
            next[roomName] = {p: remainingP, n: remainingIds.length, t: sinceParked};
            continue;
        }
        const before = prev[roomName];
        const moved = !before || before.p !== r.p || before.n !== r.n;
        const since = moved ? Game.time : before.t;
        if (!moved && Game.time - since >= REAP_STALL_TICKS) {
            removeSites(r.ids);
            continue;
        }
        next[roomName] = {p: r.p, n: r.n, t: since};
    }
    Memory._reapStall = next;
    return removed;
}

module.exports = {
    reapParkedRemoteSites,
    clearStaleLinkMemory,
    isBadStructure,
    removeBadStructures,
    performCleanup,
    roomHygiene,
    sweepStrandedRemoteSites,
};
