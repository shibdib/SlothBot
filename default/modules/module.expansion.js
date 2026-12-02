/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {findRoute} = require('pathRoute');
const {canSpareCpuForRoom, averageTickCpu} = require('hcReadiness');
const season = require('module.season');
const remoteMining = require('remoteMining');

let _lastRun = 0;
let _lastRejectLog = 0;
let _terrainCache = {}; // Terrain is static — cache forever

const GREENFIELD_BORDER_BONUS = 3000;
/** Prefer unmined greenfield over converting a remote; unused GCL still claims remotes. */
const OWN_REMOTE_CLAIM_PENALTY = 4000;
/** How long after last active remote work we still treat a room as "ours" for claim scoring. */
const OWN_REMOTE_PROTECT_WINDOW = 1500;
/**
 * Source-keeper neighbors are real energy later, and they cost a guard plus
 * extra pathing. Weight them under a normal remote (hivemind uses 0.15 vs 0.25).
 */
const SK_REMOTE_SOURCE_WEIGHT = 0.6;
/**
 * While any owned room is below RCL 8, hold a new claim once rolling CPU is
 * above this fraction of the limit. The spare feeds the room that is still climbing.
 */
const UNFINISHED_CLAIM_CPU_RATIO = 0.8;
/** Skinny rooms that cannot fit both fastfill squares still claim, but rank lower. */
const FASTFILL_NO_DUAL_SQUARE_PENALTY = 1500;
/** Drones that leave with the claimer. The rebuild op still wants 6 and counts these. */
const CLAIM_PIONEER_COUNT = 2;

function claimSupportLive(aux) {
    return !!(aux && (aux.type === 'claim' || aux.type === 'rebuild'));
}

function routeDistance(from, to) {
    const route = findRoute(from, to, {shortest: true});
    return Array.isArray(route) && route.length ? route.length : Infinity;
}

function isNonSelfFriendly(user) {
    return !!(user && user !== MY_USERNAME && FRIENDLIES.includes(user));
}

class ExpansionControl {
    constructor() {
        this.claimTarget = {};
        this.worthyRooms = [];
        this.roomScores = {};
    }

    run() {
        if (!MY_ROOMS.length || Object.keys(INTEL).length < 15) return;
        // Expansion decisions change slowly — no need to re-evaluate every tick
        if (_lastRun + 50 > Game.time) return;
        _lastRun = Game.time;

        this.claimTarget = Memory.claimTarget || {};
        this.purgeInvalidClaimMissions();
        this.findClaimTarget();
        this.queueExpansionScouts();

        const auxiliaryTargets = Memory.auxiliaryTargets || {};
        if (this.claimTarget.room) {
            if (!this.checkForActiveClaims(auxiliaryTargets)) {
                this.claimOperation(this.claimTarget);
            }
        } else if (_lastRejectLog + 500 < Game.time && this.worthyRooms.length) {
            _lastRejectLog = Game.time;
            const rejects = this.worthyRooms.slice(0, 5).map((room) => {
                const scored = this.roomScores[room.name];
                return `${room.name} ${scored && scored.rejectReason || 'unknown'}`;
            });
            log.a(`No claim targets (${this.worthyRooms.length}): ${rejects.join('; ')}`, 'EXPANSION CONTROL:');
        }
    }

    /**
     * Sticky claim targets must stay valid: two sources, not owned, not
     * hostile-reserved, not an ally natural remote, at least one mineable
     * remote neighbor, and not past lifetime.
     * Own remotes are allowed (score penalty) so unused GCL gets spent.
     * FORCE_CLAIM bypasses remote/ally/source gates (manual).
     */
    isClaimTargetStillValid(roomName, {allowForce = false} = {}) {
        if (Memory.noClaim && Memory.noClaim.includes(roomName)) return false;

        if (allowForce && FORCE_CLAIM && roomName === FORCE_CLAIM) {
            const forceIntel = INTEL[roomName];
            if (forceIntel && forceIntel.owner) return false;
            if (typeof IS_SEASON !== 'undefined' && IS_SEASON && !season.seasonForceClaimOk(roomName)) return false;
            return true;
        }

        const targetIntel = INTEL[roomName];
        if (!targetIntel) return false;
        if (targetIntel.owner) return false;
        if (targetIntel.sources !== 2) return false;

        const hostileReservation = targetIntel.reservation &&
            targetIntel.reservation !== MY_USERNAME && targetIntel.reservation !== 'Invader';
        if (hostileReservation) return false;

        if (this.claimTarget.tick != null && this.claimTarget.tick + CREEP_LIFE_TIME < Game.time) {
            return false;
        }

        const allyRemote = this.getAllyRemoteBlock(roomName);
        if (allyRemote) return false;

        if (this.noRemoteReject(roomName)) return false;

        if (typeof IS_SEASON !== 'undefined' && IS_SEASON && targetIntel.thoriumAmount === 0) {
            return false;
        }

        return true;
    }

    clearClaimTarget(reason) {
        if (this.claimTarget.room) {
            log.a(`Refreshing claim target. Old claim target - ${this.claimTarget.room}${reason ? ` (${reason})` : ''}`, 'EXPANSION CONTROL:');
        }
        Memory.claimTarget = {};
        this.claimTarget = {};
    }

    /**
     * Drop queued claim/rebuild missions that violate source, ally-remote,
     * or no-mineable-remote rules. Own remotes stay queued so unused GCL
     * can convert them. FORCE_CLAIM rooms are left alone.
     */
    purgeInvalidClaimMissions() {
        const targets = Memory.auxiliaryTargets;
        if (!targets) return;
        for (const roomName in targets) {
            const t = targets[roomName];
            if (!t || (t.type !== 'claim' && t.type !== 'rebuild')) continue;

            if (!t.manual && Memory.noClaim && Memory.noClaim.includes(roomName)) {
                log.a(`Canceling ${t.type} mission for ${roomLink(roomName)}: Memory.noClaim`, 'EXPANSION CONTROL:');
                delete targets[roomName];
                continue;
            }

            if (FORCE_CLAIM && roomName === FORCE_CLAIM) continue;

            const intel = INTEL[roomName];
            if (intel && intel.owner === MY_USERNAME) continue; // already claimed — let op finish/clean

            if (intel && intel.sources !== 2) {
                log.a(`Canceling ${t.type} mission for ${roomLink(roomName)}: sources=${intel.sources} (need 2)`, 'EXPANSION CONTROL:');
                delete targets[roomName];
                continue;
            }

            const allyRemote = this.getAllyRemoteBlock(roomName);
            if (allyRemote) {
                log.a(`Canceling ${t.type} mission for ${roomLink(roomName)}: ${allyRemote.rejectReason}`, 'EXPANSION CONTROL:');
                delete targets[roomName];
                continue;
            }

            const noRemotes = this.noRemoteReject(roomName, {requireKnown: true});
            if (!noRemotes) continue;

            log.a(`Canceling ${t.type} mission for ${roomLink(roomName)}: ${noRemotes}`, 'EXPANSION CONTROL:');
            delete targets[roomName];
        }
    }

    findClaimTarget() {
        if (this.claimTarget.room) {
            if (this.isClaimTargetStillValid(this.claimTarget.room, {
                allowForce: !!(FORCE_CLAIM && this.claimTarget.room === FORCE_CLAIM),
            })) {
                return;
            }
            const reason = this.explainClaimInvalid(this.claimTarget.room);
            this.clearClaimTarget(reason);
        }

        if (FORCE_CLAIM && (!INTEL[FORCE_CLAIM] || !INTEL[FORCE_CLAIM].owner)
            && !(Memory.noClaim && Memory.noClaim.includes(FORCE_CLAIM))
            && season.seasonForceClaimOk(FORCE_CLAIM)) {
            this.claimTarget = {room: FORCE_CLAIM, tick: Game.time};
            Memory.claimTarget = this.claimTarget;
            return;
        }

        this.filterWorthyRooms();
        if (!this.worthyRooms.length) return;

        this.scoreRooms();
        const candidates = this.worthyRooms
            .map(room => ({room, ...this.roomScores[room.name]}))
            .filter(r => r.claimValue != null && r.claimValue > -Infinity);
        const withThorium = (typeof IS_SEASON !== 'undefined' && IS_SEASON)
            ? candidates.filter(r => r.room && r.room.thoriumAmount > 0)
            : null;
        const pool = (withThorium && withThorium.length) ? withThorium : candidates;
        const max = _.max(pool, 'claimValue');
        if (max && max.room) {
            this.claimTarget = {room: max.room.name, tick: Game.time};
            Memory.claimTarget = this.claimTarget;
        }
    }

    explainClaimInvalid(roomName) {
        if (Memory.noClaim && Memory.noClaim.includes(roomName)) return 'Memory.noClaim';
        const intel = INTEL[roomName];
        if (!intel) return 'no intel';
        if (intel.owner) return `owned by ${intel.owner}`;
        if (intel.sources !== 2) return `sources=${intel.sources} (need 2)`;
        if (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader') {
            return `reserved by ${intel.reservation}`;
        }
        if (this.claimTarget.tick != null && this.claimTarget.tick + CREEP_LIFE_TIME < Game.time) {
            return 'expired';
        }
        const allyRemote = this.getAllyRemoteBlock(roomName);
        if (allyRemote) return allyRemote.rejectReason;
        const noRemotes = this.noRemoteReject(roomName);
        if (noRemotes) return noRemotes;
        if (typeof IS_SEASON !== 'undefined' && IS_SEASON && intel.thoriumAmount === 0) {
            return 'no thorium';
        }
        return 'invalid';
    }

    filterWorthyRooms() {
        const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
        const worthy = [];
        if (idx && idx.claimCandidates) {
            for (const roomName of idx.claimCandidates) {
                const room = INTEL[roomName];
                if (!room) continue;
                if (room.sources !== 2) continue;
                if (Memory.noClaim && Memory.noClaim.includes(roomName)) continue;
                if (this.checkNeighboringRooms(room.name) && findClosestOwnedRoom(room.name, true) <= 14) {
                    worthy.push(room);
                }
            }
        } else {
            for (const roomName in INTEL) {
                const room = INTEL[roomName];
                if (!room || !room.hubCheck || room.owner) continue;
                if (room.sources !== 2) continue;
                if (room.cached + 10000 <= Game.time) continue;
                if (room.noClaim && room.noClaim >= Game.time) continue;
                if (Memory.noClaim && Memory.noClaim.includes(roomName)) continue;
                if (room.obstacles) continue;
                if (room.reservation && room.reservation !== MY_USERNAME) continue;
                if (this.checkNeighboringRooms(room.name) && findClosestOwnedRoom(room.name, true) <= 14) {
                    worthy.push(room);
                }
            }
        }
        this.worthyRooms = worthy;
    }

    checkNeighboringRooms(roomName) {
        // Exits are stable; use the shared roomExits cache when available.
        const exits = typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
        const neighboring = Object.values(exits);
        for (const neighbor of neighboring) {
            const intel = INTEL[neighbor];
            if (!intel) continue;
            if (intel.owner && HOSTILES.includes(intel.owner)) return false;
            if (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader') return false;
        }
        return true;
    }

    clearExpansionIntelFields() {
        const cleared = new Set();
        const clearIntel = (intel) => {
            if (!intel?.name || cleared.has(intel.name)) return;
            cleared.add(intel.name);
            delete intel.claimValue;
            delete intel.rejectReason;
        };

        for (const room of this.worthyRooms) clearIntel(room);

        const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
        if (idx && idx.claimCandidates) {
            for (const roomName of idx.claimCandidates) clearIntel(INTEL[roomName]);
            return;
        }
        for (const intel of Object.values(INTEL)) clearIntel(intel);
    }

    collectOwnedRoomsByAffiliation(idx) {
        const friendlyRooms = [];
        const enemyRooms = [];
        for (let i = 0; i < FRIENDLIES.length; i++) {
            const rooms = idx.byOwner[FRIENDLIES[i]];
            if (!rooms) continue;
            for (let j = 0; j < rooms.length; j++) {
                const intel = rooms[j];
                if (intel?.level && intel.owner) friendlyRooms.push(intel);
            }
        }
        for (let i = 0; i < HOSTILES.length; i++) {
            const rooms = idx.byOwner[HOSTILES[i]];
            if (!rooms) continue;
            for (let j = 0; j < rooms.length; j++) {
                const intel = rooms[j];
                if (intel?.level && intel.owner) enemyRooms.push(intel);
            }
        }
        return {friendlyRooms, enemyRooms};
    }

    scoreRooms() {
        this.roomScores = {};
        this.clearExpansionIntelFields();

        const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
        let friendlyRooms = [];
        let enemyRooms = [];
        if (idx && idx.byOwner) {
            ({friendlyRooms, enemyRooms} = this.collectOwnedRoomsByAffiliation(idx));
        } else {
            for (const intel of Object.values(INTEL)) {
                if (!intel || !intel.level || !intel.owner) continue;
                if (FRIENDLIES.includes(intel.owner)) friendlyRooms.push(intel);
                else if (HOSTILES.includes(intel.owner)) enemyRooms.push(intel);
            }
        }

        for (const room of this.worthyRooms) {
            this.roomScores[room.name] = this.calculateRoomScore(room, friendlyRooms, enemyRooms);
        }
    }

    /**
     * Colonies that currently (or very recently) treat this room as a remote.
     * Uses live ROOM_REMOTE_TARGETS plus remoteRoom parents. That list is
     * pruned to colonies that still target the room, have creeps there, or
     * tracked it in the last 500 ticks. The activeRemote window is what
     * keeps a room protected after the workforce has left.
     * @param {object} room - intel object
     * @param {string} [roomName] - fallback when intel.name is missing
     */
    getOwnRemoteParents(room, roomName) {
        const name = (room && room.name) || roomName;
        const parents = new Set();

        if (name) {
            const targets = global.ROOM_REMOTE_TARGETS;
            if (targets) {
                for (let i = 0; i < MY_ROOMS.length; i++) {
                    const colony = MY_ROOMS[i];
                    const list = targets[colony];
                    if (!list || !list.length) continue;
                    for (let j = 0; j < list.length; j++) {
                        if (list[j] && list[j].room === name) {
                            parents.add(colony);
                            break;
                        }
                    }
                }
            }
        }

        // Recently worked remote (activeRemote is vision-backed; keep a full creep lifetime)
        const activeAt = room && room.activeRemote;
        if (activeAt && activeAt + OWN_REMOTE_PROTECT_WINDOW > Game.time) {
            const fromIntel = room.remoteRoom || [];
            for (let i = 0; i < fromIntel.length; i++) {
                if (MY_ROOMS.includes(fromIntel[i])) parents.add(fromIntel[i]);
            }
        }

        // Live remote workforce still assigned here (covers global-reset gaps in ROOM_REMOTE_TARGETS)
        if (name) {
            const acc = (c) => {
                if (!c.my || c.memory.destination !== name) return;
                const role = c.memory.role;
                if (role !== 'remoteHarvester' && role !== 'reserver' && role !== 'remoteHauler' &&
                    role !== 'remoteBuilder' && role !== 'roadBuilder') return;
                const colony = c.memory.colony;
                if (colony && MY_ROOMS.includes(colony)) parents.add(colony);
            };
            const grouped = global.world && global.world.colonyCreeps;
            if (grouped) {
                for (const colonyName in grouped) {
                    const list = grouped[colonyName];
                    for (let i = 0; i < list.length; i++) acc(list[i]);
                }
            } else {
                for (const creepName in Game.creeps) acc(Game.creeps[creepName]);
            }
        }

        return [...parents];
    }

    /** Rooms we already mine as remotes. Score penalty, not a hard block. */
    getOwnRemoteBlock(room, roomName) {
        if (!room && !roomName) return null;
        const parents = this.getOwnRemoteParents(room || {}, roomName || (room && room.name));
        if (!parents.length) return null;
        return {
            rejectReason: `owned remote of ${parents.join(',')}`,
            remoteClaim: `owned remote of ${parents.join(',')}`,
        };
    }

    /**
     * Hard block: rooms that are natural remotes of FRIENDLIES (exit neighbor
     * owned or reserved by a non-self friendly). Mining uses the tighter
     * allyHoldsRemote; expansion still will not claim next to an ally colony.
     */
    getAllyRemoteBlock(roomName) {
        // Exits are stable; use the shared roomExits cache when available.
        const exitsByDirection = typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
        const exits = Object.values(exitsByDirection || {});
        for (let i = 0; i < exits.length; i++) {
            const neighbor = exits[i];
            const intel = INTEL[neighbor];
            if (!intel) continue;

            if (isNonSelfFriendly(intel.owner)) {
                return {
                    rejectReason: `ally ${intel.owner} remote of ${neighbor}`,
                    remoteClaim: `ally remote of ${neighbor} (${intel.owner})`,
                };
            }
            if (isNonSelfFriendly(intel.reservation)) {
                return {
                    rejectReason: `ally ${intel.reservation} reserved neighbor ${neighbor}`,
                    remoteClaim: `ally reserved neighbor ${neighbor} (${intel.reservation})`,
                };
            }
        }
        return null;
    }

    /**
     * Exit neighbors this colony could actually remote after claiming.
     * Local sources are not remotes. Owned rooms, hostile/ally reservations,
     * and remotes an ally is holding (allyHoldsRemote: owner/reserve/WORK/CLAIM,
     * or a closer ally colony we are not already mining) are occupied.
     * Our own reserved remotes still count — the new colony would take them.
     */
    getClaimRemoteAccess(roomName) {
        // Exits are stable; use the shared roomExits cache when available.
        const exitsByDirection = typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
        const neighboring = Object.values(exitsByDirection || {});
        let sources = 0;
        let unscouted = 0;
        let occupied = 0;
        let empty = 0;

        for (let i = 0; i < neighboring.length; i++) {
            const neighbor = neighboring[i];
            if (MY_ROOMS && MY_ROOMS.includes(neighbor)) {
                occupied++;
                continue;
            }
            const intel = INTEL[neighbor];
            if (!intel) {
                unscouted++;
                continue;
            }
            if (intel.owner) {
                occupied++;
                continue;
            }
            if (isNonSelfFriendly(intel.reservation) || isNonSelfFriendly(intel.user)) {
                occupied++;
                continue;
            }
            const heldReservation = intel.reservation &&
                intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader';
            if (heldReservation) {
                occupied++;
                continue;
            }
            if (remoteMining.allyHoldsRemote(neighbor)) {
                occupied++;
                continue;
            }
            if (intel.sources == null) {
                unscouted++;
                continue;
            }
            const nSources = intel.sources || 0;
            if (!nSources) {
                empty++;
                continue;
            }
            sources += nSources * (intel.sk ? SK_REMOTE_SOURCE_WEIGHT : 1);
        }

        return {
            sources,
            unscouted,
            occupied,
            empty,
            neighbors: neighboring.length,
            rejectReason: `no remote sources (neighbors=${neighboring.length}, occupied=${occupied}, empty=${empty}, unscouted=${unscouted})`,
        };
    }

    /**
     * @param {string} roomName
     * @param {{requireKnown?: boolean}} [options] - if true, unscouted neighbors
     *   do not count; used so we do not launch a claimer into a highway pocket.
     * @returns {string|null}
     */
    noRemoteReject(roomName, {requireKnown = false} = {}) {
        const access = this.getClaimRemoteAccess(roomName);
        if (access.sources > 0) return null;
        if (!requireKnown && access.unscouted > 0) return null;
        return access.rejectReason;
    }

    calculateRoomScore(room, friendlyRooms, enemyRooms) {
        let score = 10000;

        if (room.sources !== 2) {
            return {rejectReason: `sources=${room.sources} (need 2)`};
        }

        if (room.failedClaim) {
            if (room.failedClaim >= 5) {
                return {rejectReason: `failedClaim=${room.failedClaim} (>=5)`};
            }
            score -= room.failedClaim * 1000;
        }

        const ownRemote = this.getOwnRemoteBlock(room, room.name);
        if (ownRemote) score -= OWN_REMOTE_CLAIM_PENALTY;

        const allyRemote = this.getAllyRemoteBlock(room.name);
        if (allyRemote) {
            return {
                rejectReason: allyRemote.rejectReason,
                remoteClaim: allyRemote.remoteClaim,
            };
        }

        // Proximity to owned vs allied rooms — border claims (dist 1–2 to our rooms) are desired
        let closestOwn = Infinity;
        let closestOwnRoom;
        let closestAlly = Infinity;
        let closestAllyRoom;
        for (const fRoom of friendlyRooms) {
            const linearDist = Game.map.getRoomLinearDistance(room.name, fRoom.name);
            if (linearDist > 20) continue;
            const distance = routeDistance(room.name, fRoom.name);
            const isMine = fRoom.owner === MY_USERNAME;
            if (isMine) {
                if (distance < closestOwn) {
                    closestOwn = distance;
                    closestOwnRoom = fRoom.name;
                }
            } else if (distance < closestAlly) {
                closestAlly = distance;
                closestAllyRoom = fRoom.name;
            }
        }

        if (closestAlly <= 2) {
            return {rejectReason: `ally ${closestAllyRoom} too close (route dist ${closestAlly})`};
        }

        if (closestOwn === Infinity) {
            return {rejectReason: 'no owned room within 20 linear tiles'};
        }

        if (closestOwn <= 2) {
            score += GREENFIELD_BORDER_BONUS;
        } else {
            const ownAdjust = this.friendlyRoomScoreAdjustment(closestOwn);
            if (!Number.isFinite(ownAdjust)) {
                return {rejectReason: `owned ${closestOwnRoom} too far (route dist ${closestOwn})`};
            }
            score += ownAdjust;
        }

        if (AVOID_ALLIED_SECTORS && closestAllyRoom && closestAlly <= 6 && sameSectorCheck(room.name, closestAllyRoom)) {
            score -= 500;
        }

        // Proximity to enemy rooms — linear distance is always <= route distance, so use it to skip
        for (const eRoom of enemyRooms) {
            const linearDist = Game.map.getRoomLinearDistance(room.name, eRoom.name);
            if (linearDist > 6) continue;
            // Only call findRoute when the enemy is close enough to matter
            const distance = linearDist <= 3
                ? routeDistance(room.name, eRoom.name)
                : linearDist;
            if (distance <= 3) score -= 10000 / distance;
            else if (distance < 6) score -= 250;
        }

        // Neighbor remotes only. Own sources used to seed this count, so a
        // 2-source pocket surrounded by our/ally rooms never hit the reject.
        const remoteAccess = this.getClaimRemoteAccess(room.name);
        if (!remoteAccess.sources && !remoteAccess.unscouted) {
            return {rejectReason: remoteAccess.rejectReason};
        }
        score += remoteAccess.sources * 250;
        if (remoteAccess.unscouted) score += remoteAccess.unscouted * 100;

        score -= this.getSwampPenalty(room.name);

        // Dual-square rooms rank above skinny rooms that fall back to dynamic.
        // INTEL.fastfillFit (boolean) is the cheap plug-in; otherwise sample
        // via planTemplates.fastfillFit(roomName).
        let fitOk = room.fastfillFit;
        if (fitOk == null) {
            try {
                const templates = require('planTemplates');
                if (templates && typeof templates.fastfillFit === 'function') {
                    const fit = templates.fastfillFit(room.name);
                    if (fit) fitOk = fit.ok;
                }
            } catch (e) { /* planner not loaded in unit tests */ }
        }
        if (fitOk === false) score -= FASTFILL_NO_DUAL_SQUARE_PENALTY;

        // A duplicate mineral used to halve the whole score, so a far unique
        // mineral beat a border room. Only the mineral term moves.
        const mineralBonus = this.getMineralBonus(room.mineral);
        if (!MY_MINERALS[room.mineral]) score += mineralBonus;
        else score += Math.floor(mineralBonus / 2);

        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
            score += season.roomNorthValue(room.name) * 150;
            // `thoriumAmount` is null until a scout/observer looks. Do not treat
            // unknown as empty — that used to -2000 every unsurveyed candidate.
            const thoriumAmt = room.thoriumAmount;
            if (thoriumAmt == null) {
                score -= 400;
            } else if (!(thoriumAmt > 0)) {
                score -= 8000;
            } else {
                score += Math.min(thoriumAmt / 5, 12000);
            }
        }

        if (myRoomInSectorCheck(room.name)) score += 7000;

        const result = {claimValue: score};
        if (ownRemote) result.remoteClaim = ownRemote.remoteClaim;
        return result;
    }

    getSwampPenalty(roomName) {
        if (_terrainCache[roomName] !== undefined) return _terrainCache[roomName];
        const terrain = Game.map.getRoomTerrain(roomName);
        let penalty = 0;
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (terrain.get(x, y) === TERRAIN_MASK_SWAMP) penalty += 10;
            }
        }
        _terrainCache[roomName] = penalty;
        return penalty;
    }

    friendlyRoomScoreAdjustment(distance) {
        return distance === 3 ? 2000 : distance < 7 ? 100 : distance > 15 ? -Infinity : 1;
    }

    getMineralBonus(mineralType) {
        const bonusTable = {
            [RESOURCE_OXYGEN]: 1500,
            [RESOURCE_HYDROGEN]: 1500,
            [RESOURCE_LEMERGIUM]: 750,
            [RESOURCE_KEANIUM]: 500
        };
        return bonusTable[mineralType] || 200;
    }

    /**
     * A confirmed RCL 1–7 room blocks another claim when the empire is already
     * spending most of the CPU limit. All-RCL8 empires keep the normal spare check.
     * @returns {{room: string, level: number, avg: number, limit: number}|null}
     */
    unfinishedRoomHoldsClaim() {
        if (typeof MY_ROOMS === 'undefined' || !MY_ROOMS || !MY_ROOMS.length) return null;
        let lagging = null;
        let level = 0;
        for (let i = 0; i < MY_ROOMS.length; i++) {
            const name = MY_ROOMS[i];
            const room = Game.rooms[name];
            let seen = 0;
            if (room && room.controller && room.controller.my) {
                seen = room.controller.level || room.level || 0;
            } else if (typeof INTEL !== 'undefined' && INTEL[name] && INTEL[name].level) {
                seen = INTEL[name].level;
            }
            if (seen > 0 && seen < 8) {
                lagging = name;
                level = seen;
                break;
            }
        }
        if (!lagging) return null;
        const limit = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.limit) || 20;
        const avg = averageTickCpu();
        if (!(avg > limit * UNFINISHED_CLAIM_CPU_RATIO)) return null;
        return {room: lagging, level, avg, limit};
    }

    claimOperation(claimTarget, options = {}) {
        const roomName = claimTarget.room;

        if (Memory.noClaim && Memory.noClaim.includes(roomName)) {
            this.clearClaimTarget('Memory.noClaim');
            return;
        }

        // Final gate before launching (skip remote/ally/source gates only for FORCE_CLAIM)
        if (!(FORCE_CLAIM && roomName === FORCE_CLAIM)) {
            const intel = INTEL[roomName];
            if (!intel || intel.sources !== 2) {
                this.clearClaimTarget(!intel ? 'no intel' : `sources=${intel.sources} (need 2)`);
                return;
            }
            const allyRemote = this.getAllyRemoteBlock(roomName);
            if (allyRemote) {
                this.clearClaimTarget(allyRemote.rejectReason);
                return;
            }
            const remoteAccess = this.getClaimRemoteAccess(roomName);
            if (!remoteAccess.sources) {
                // Keep a sticky target while neighbors are unscouted so expansion
                // scouts fill intel. Drop it once every exit is known-empty.
                if (!remoteAccess.unscouted) this.clearClaimTarget(remoteAccess.rejectReason);
                return;
            }
        }

        const noviceRoom = MY_ROOMS.find(r => Game.rooms[r] && roomStatus(r) === 'novice');
        const limit = noviceRoom
            ? 3
            : Memory.cpuTracking && Memory.cpuTracking.roomPenalty && Memory.cpuTracking.roomPenalty + 50000 > Game.time
                ? Game.gcl.level - 1
                : Game.gcl.level;

        if (!Memory.auxiliaryTargets) Memory.auxiliaryTargets = {};

        const forceClaim = !!(FORCE_CLAIM && roomName === FORCE_CLAIM);
        const manual = forceClaim || options.fromSiege;
        let cpu = manual ? {ok: true} : canSpareCpuForRoom();
        if (cpu.ok && !manual) {
            const lag = this.unfinishedRoomHoldsClaim();
            if (lag) {
                cpu = {
                    ok: false,
                    reason: `finish ${lag.room} RCL${lag.level} (${lag.avg.toFixed(0)}/${lag.limit})`,
                    avg: lag.avg,
                    spare: lag.limit - lag.avg,
                    need: lag.limit * UNFINISHED_CLAIM_CPU_RATIO,
                };
            }
        }

        const hasStorage = MY_ROOMS.some(r => Game.rooms[r] && Game.rooms[r].storage);
        if (limit > MY_ROOMS.length && MAX_LEVEL >= 4 && hasStorage && !Memory.auxiliaryTargets[roomName] && cpu.ok) {
            Memory.claimTarget = {};
            Memory.auxiliaryTargets[roomName] = {
                tick: Game.time,
                type: 'claim',
                priority: PRIORITIES.priority
            };
            log.a(`Claim Mission for ${roomLink(roomName)} initiated.`, 'EXPANSION CONTROL:');
        } else if (!cpu.ok) {
            if (_lastRejectLog + 500 < Game.time) {
                _lastRejectLog = Game.time;
                const why = cpu.reason && cpu.reason.indexOf('finish ') === 0
                    ? cpu.reason
                    : `no CPU spare for another room (${cpu.reason})`;
                log.a(`Holding claim of ${roomLink(roomName)} — ${why}.`, 'EXPANSION CONTROL:');
            }
            if (!Memory.claimTarget || Memory.claimTarget.room !== roomName) {
                Memory.claimTarget = {room: roomName, tick: Game.time};
            }
        } else if (!Memory.claimTarget || Memory.claimTarget.room !== roomName) {
            log.a(`Next claim target set to ${roomLink(roomName)} once GCL allows (${MY_ROOMS.length}/${limit}).`, 'EXPANSION CONTROL:');
            Memory.claimTarget = {room: roomName, tick: Game.time};
        }
    }

    checkForActiveClaims(auxiliaryTargets) {
        if (!auxiliaryTargets) return false;
        for (const key in auxiliaryTargets) {
            const target = auxiliaryTargets[key];
            if (target && (target.type === 'rebuild' || target.type === 'claim')) return true;
        }
        return false;
    }

    auditExpansion() {
        const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
        const candidateNames = idx && idx.claimCandidates
            ? [...idx.claimCandidates]
            : Object.keys(INTEL).filter((name) => {
                const room = INTEL[name];
                return room && room.hubCheck && room.sources === 2 && !room.owner && (!room.cached || room.cached + 10000 > Game.time);
            });

        const worthyReject = {};
        const worthy = [];
        for (const roomName of candidateNames) {
            const room = INTEL[roomName];
            if (!room) continue;
            if (!this.checkNeighboringRooms(room.name)) {
                worthyReject.neighboringCheck = (worthyReject.neighboringCheck || 0) + 1;
                continue;
            }
            if (findClosestOwnedRoom(room.name, true) > 14) {
                worthyReject.tooFar = (worthyReject.tooFar || 0) + 1;
                continue;
            }
            worthy.push(room);
        }

        this.worthyRooms = worthy;
        this.scoreRooms();

        const scored = [];
        const scoreRejected = [];
        for (const room of worthy) {
            const scoredRoom = this.roomScores[room.name];
            if (scoredRoom && scoredRoom.claimValue != null && scoredRoom.claimValue > -Infinity) {
                const entry = {room: room.name, claimValue: scoredRoom.claimValue};
                if (scoredRoom.remoteClaim) entry.remoteClaim = scoredRoom.remoteClaim;
                const access = this.getClaimRemoteAccess(room.name);
                entry.remotes = `${access.sources}s occ=${access.occupied} empty=${access.empty} unscout=${access.unscouted}`;
                scored.push(entry);
            } else {
                let reason = scoredRoom?.rejectReason;
                if (!reason && scoredRoom?.claimValue != null && !Number.isFinite(scoredRoom.claimValue)) {
                    reason = 'score not finite';
                }
                const rejected = {room: room.name, reason: reason || 'unknown', claimValue: scoredRoom?.claimValue};
                if (scoredRoom?.remoteClaim) rejected.remoteClaim = scoredRoom.remoteClaim;
                scoreRejected.push(rejected);
            }
        }
        scored.sort((a, b) => b.claimValue - a.claimValue);

        const limit = Game.gcl.level;
        const cpu = canSpareCpuForRoom();
        return {
            claimTarget: Memory.claimTarget,
            cpu: {ok: cpu.ok, reason: cpu.reason || null, avg: cpu.avg, spare: cpu.spare, need: cpu.need},
            unfinished: this.unfinishedRoomHoldsClaim(),
            gcl: {owned: MY_ROOMS.length, level: Game.gcl.level, claimSlots: limit},
            funnel: {
                claimCandidates: candidateNames.length,
                worthy: worthy.length,
                worthyReject,
                scored: scored.length,
                scoreRejected: scoreRejected.length,
            },
            topScored: scored.slice(0, 8),
            topRejected: scoreRejected.slice(0, 10),
        };
    }

    queueExpansionScouts() {
        const candidates = [];
        const stale = (name) => {
            const intel = INTEL[name];
            if (!intel || !intel.hubCheck || intel.cached + 10000 <= Game.time) return true;
            if (typeof IS_SEASON !== 'undefined' && IS_SEASON && intel.thoriumAmount == null) return true;
            return false;
        };

        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) {
            for (let i = 0; i < this.worthyRooms.length; i++) {
                const room = this.worthyRooms[i];
                if (room && room.thoriumAmount == null) candidates.push(room.name);
            }
        }

        if (this.claimTarget.room) {
            candidates.push(this.claimTarget.room);
            // Exits are stable; use the shared roomExits cache when available.
            const exits = typeof global.roomExits === 'function' ? global.roomExits(this.claimTarget.room) : Game.map.describeExits(this.claimTarget.room);
            for (const n of Object.values(exits || {})) candidates.push(n);
        }
        for (const room of this.worthyRooms.slice(0, 8)) {
            if (stale(room.name)) candidates.push(room.name);
        }

        const unique = [...new Set(candidates)].filter(stale).slice(0, 5);
        const prev = Memory.expansionScoutRooms;
        if (!prev || prev.length !== unique.length || unique.some((r, i) => prev[i] !== r)) {
            Memory.expansionScoutRooms = unique;
        }
        if (!unique.length) return;
        if (!Memory.auxiliaryTargets) Memory.auxiliaryTargets = {};
        for (const roomName of unique) {
            const existing = Memory.auxiliaryTargets[roomName];
            if (existing && (existing.type === 'claim' || existing.type === 'rebuild')) continue;
            if (!existing || existing.type !== 'scout') {
                Memory.auxiliaryTargets[roomName] = {
                    tick: Game.time,
                    type: 'scout',
                    priority: PRIORITIES.priority,
                };
            }
        }
    }
}

profiler.registerClass(ExpansionControl, 'ExpansionControl');

function tryQueueClaimMission(roomName, options = {}) {
    if (!roomName) return false;
    if (Memory.noClaim && Memory.noClaim.includes(roomName)) return false;

    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    const force = !!(typeof FORCE_CLAIM !== 'undefined' && FORCE_CLAIM && roomName === FORCE_CLAIM);
    const live = Game.rooms[roomName];
    const liveOwner = live && live.controller && live.controller.owner && live.controller.owner.username;
    if (liveOwner) return false;
    if (!live && intel && intel.owner) return false;
    if (!force && (!intel || intel.sources !== 2)) return false;

    if (!Memory.auxiliaryTargets) Memory.auxiliaryTargets = {};
    const aux = Memory.auxiliaryTargets[roomName];
    if (aux && (aux.type === 'claim' || aux.type === 'rebuild')) return true;

    const expansion = new ExpansionControl();
    expansion.claimTarget = Memory.claimTarget || {};
    if (!force && expansion.getAllyRemoteBlock(roomName)) return false;
    if (!force && expansion.noRemoteReject(roomName, {requireKnown: true})) return false;

    if (expansion.checkForActiveClaims(Memory.auxiliaryTargets)) {
        if (!Memory.claimTarget || Memory.claimTarget.room !== roomName) {
            Memory.claimTarget = {room: roomName, tick: Game.time};
            log.a(`Siege ${roomLink(roomName)} unowned — sticky claim after current expansion.`, 'EXPANSION CONTROL:');
        }
        return false;
    }

    expansion.claimOperation({room: roomName, tick: Game.time}, {fromSiege: !!options.fromSiege});
    const queued = Memory.auxiliaryTargets[roomName];
    return !!(queued && (queued.type === 'claim' || queued.type === 'rebuild'));
}

ExpansionControl.tryQueueClaimMission = tryQueueClaimMission;
ExpansionControl.claimSupportLive = claimSupportLive;
ExpansionControl.CLAIM_PIONEER_COUNT = CLAIM_PIONEER_COUNT;
ExpansionControl.UNFINISHED_CLAIM_CPU_RATIO = UNFINISHED_CLAIM_CPU_RATIO;
ExpansionControl.SK_REMOTE_SOURCE_WEIGHT = SK_REMOTE_SOURCE_WEIGHT;
ExpansionControl.FASTFILL_NO_DUAL_SQUARE_PENALTY = FASTFILL_NO_DUAL_SQUARE_PENALTY;
module.exports = ExpansionControl;
