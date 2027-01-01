/*
 * RCL8 rampart threat band. Scans INTEL on a cadence and caches the band on the
 * room heap. barrierHitsTarget and resolveWallerNeed only read the cache, so no
 * INTEL walk runs per call.
 *
 * Bands:
 *   0  peaceful baseline (the 10M RCL8 floor)
 *   1  a non-friendly player room is within NEAR_RANGE linear rooms (30M)
 *   2  frontline (100M): player threat (>= 3) on this room, a non-friendly
 *      player in an exit-adjacent room, or hostile power seen here with a
 *      player nearby
 *
 * Decay: frontline holds BAND_FRONT_TTL ticks after its last sighting, then
 * drops to band 1. Band 1 holds BAND_NEAR_TTL ticks after the last sighting of
 * any band, then drops to 0.
 */

'use strict';

const NEAR_RANGE = 5;
const REFRESH_EVERY = 25;
const BAND_FRONT_TTL = 500;
const BAND_NEAR_TTL = 1000;
const THREAT_PLAYER = 3;

function heapOf(room) {
    if (!room || !room.name) return null;
    if (typeof global.roomHeap === 'function') return global.roomHeap(room.name);
    if (!room._rtHeap) room._rtHeap = {};
    return room._rtHeap;
}

function nowOf(now) {
    if (now != null) return now;
    return typeof Game !== 'undefined' ? Game.time : 0;
}

/** Band from the cached sighting ticks. Decays on read, so it also falls between refreshes. */
function bandFromHeap(heap, now) {
    if (!heap) return 0;
    if (heap._rtF != null && now - heap._rtF <= BAND_FRONT_TTL) return 2;
    if (heap._rtT != null && now - heap._rtT <= BAND_NEAR_TTL) return 1;
    return 0;
}

function threatOf(intel, now) {
    if (!intel) return 0;
    try {
        return require('module.threatDecay').readThreat(intel, now) || 0;
    } catch (e) {
        return intel.threatLevel || 0;
    }
}

/** Non-friendly player owner. NPC owners and our own name do not count. */
function hostilePlayer(owner) {
    if (!owner) return false;
    if (owner === 'Invader' || owner === 'Source Keeper') return false;
    if (typeof MY_USERNAME !== 'undefined' && owner === MY_USERNAME) return false;
    if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.indexOf(owner) !== -1) return false;
    return true;
}

function linearDistance(a, b) {
    try {
        return Game.map.getRoomLinearDistance(a, b);
    } catch (e) {
        return 99;
    }
}

function excludeSet(exclude) {
    const skip = Object.create(null);
    if (!exclude) return skip;
    if (typeof exclude === 'string') {
        skip[exclude] = true;
        return skip;
    }
    if (Array.isArray(exclude)) {
        for (let i = 0; i < exclude.length; i++) {
            if (exclude[i]) skip[exclude[i]] = true;
        }
        return skip;
    }
    for (const k in exclude) {
        if (exclude[k]) skip[k] = true;
    }
    return skip;
}

/**
 * Owner -> room names. Uses the shared intel index when it is loaded. Without it
 * (standalone module load), derives the hostile entries from INTEL, which costs
 * a full walk.
 */
function roomsByOwner() {
    if (typeof getIntelIndexes === 'function') return getIntelIndexes().byOwner;
    const byOwner = Object.create(null);
    if (typeof INTEL === 'undefined' || !INTEL) return byOwner;
    for (const roomName in INTEL) {
        const owner = INTEL[roomName] && INTEL[roomName].owner;
        if (!hostilePlayer(owner)) continue;
        if (!byOwner[owner]) byOwner[owner] = [];
        byOwner[owner].push(roomName);
    }
    return byOwner;
}

/**
 * One pass over the player-owner index: is a hostile player within NEAR_RANGE,
 * and is one exit-adjacent. Only hostile player rooms are visited, so the cost
 * scales with those rooms rather than with the size of INTEL.
 *
 * Room-name coordinates give a cheap bounding box: a room with |dx| or |dy|
 * beyond the range being tested cannot be within NEAR_RANGE (or exit-adjacent
 * once near is already found), so the linear-distance API is only called for
 * plausible candidates. Unparseable names fall through to the API.
 */
function parseRoomCoords(name) {
    if (typeof name !== 'string') return null;
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    return {
        x: m[1] === 'E' ? parseInt(m[2], 10) : -parseInt(m[2], 10) - 1,
        y: m[3] === 'N' ? parseInt(m[4], 10) : -parseInt(m[4], 10) - 1,
    };
}

function scanNeighbors(name, exclude) {
    const out = {near: false, border: false};
    const skip = excludeSet(exclude);
    const origin = parseRoomCoords(name);
    const byOwner = roomsByOwner();
    for (const owner in byOwner) {
        if (!hostilePlayer(owner)) continue;
        const rooms = byOwner[owner];
        const visit = (other) => {
            if (!other || other === name || skip[other]) return false;
            if (origin) {
                const c = parseRoomCoords(other);
                if (c) {
                    const limit = out.near ? 1 : NEAR_RANGE;
                    if (Math.abs(c.x - origin.x) > limit || Math.abs(c.y - origin.y) > limit) return false;
                }
            }
            const d = linearDistance(name, other);
            if (d <= NEAR_RANGE) out.near = true;
            if (d === 1) out.border = true;
            return out.near && out.border;
        };
        if (rooms && typeof rooms === 'object' && typeof rooms[Symbol.iterator] === 'function') {
            for (const r of rooms) {
                const other = typeof r === 'string' ? r : (r && (r.name || r.room || r.roomName));
                if (visit(other)) return out;
            }
        } else if (rooms) {
            for (const other in rooms) {
                if (visit(other)) return out;
            }
        }
    }
    return out;
}

const ATTACK_OPS = {roomDenial: 1, stronghold: 1, harass: 1, remoteDenial: 1};

/** Destinations of active attacks. Those rooms are not near-threat for this origin. */
function activeAttackDests() {
    const dests = [];
    if (typeof Memory === 'undefined' || !Memory) return dests;
    const take = (map) => {
        if (!map) return;
        for (const dest in map) {
            const op = map[dest];
            const typ = op && (op.type || op.operation);
            if (typ && ATTACK_OPS[typ]) dests.push(dest);
        }
    };
    take(Memory.targetRooms);
    take(Memory.auxiliaryTargets);
    return dests;
}

/**
 * Cadence-gated refresh. Call from the waller queue, not per barrier call.
 * Returns the band after the refresh. Active attack dests are excluded so
 * sieging a nearby room does not itself lift this origin to the 30M/100M band.
 */
function refreshRampartThreat(room, now) {
    const t = nowOf(now);
    const heap = heapOf(room);
    if (!heap || !room.controller || !room.controller.my || !(room.controller.level >= 8)) return 0;
    if (heap._rtNext != null && t < heap._rtNext) return bandFromHeap(heap, t);
    heap._rtNext = t + REFRESH_EVERY;

    const own = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : undefined;
    const scan = scanNeighbors(room.name, activeAttackDests());
    const threat = threatOf(own, t);
    const scouting = !!(own && (own.hostilePower || 0) > 0 && scan.near);

    if (threat >= THREAT_PLAYER || scan.border || scouting) {
        heap._rtF = t;
        heap._rtT = t;
    } else if (scan.near) {
        heap._rtT = t;
    }
    return bandFromHeap(heap, t);
}

/** Cache read only. Never walks INTEL. */
function rampartThreatLevel(room, now) {
    return bandFromHeap(heapOf(room), nowOf(now));
}


/**
 * Live band for the offensive spawn gate. Does not read or write the waller
 * cache. `exclude` is destinations that must not count as near-threat when
 * gating that same attack. The waller refresh applies the same dest exclusion
 * via activeAttackDests(); the 10M/30M/100M constants are unchanged.
 */
function rampartThreatLevelExcluding(room, exclude, now) {
    const t = nowOf(now);
    if (!room || !room.controller || !room.controller.my || !(room.controller.level >= 8)) return 0;
    const own = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : undefined;
    const scan = scanNeighbors(room.name, exclude);
    const threat = threatOf(own, t);
    const scouting = !!(own && (own.hostilePower || 0) > 0 && scan.near);
    if (threat >= THREAT_PLAYER || scan.border || scouting) return 2;
    if (scan.near) return 1;
    return 0;
}

module.exports = {
    refreshRampartThreat,
    rampartThreatLevel,
    rampartThreatLevelExcluding,
    activeAttackDests,
    NEAR_RANGE,
    REFRESH_EVERY,
    BAND_FRONT_TTL,
    BAND_NEAR_TTL,
};
