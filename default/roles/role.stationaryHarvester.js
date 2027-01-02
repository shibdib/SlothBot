/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {harvestStandPos, sourceDumpLink: liveSourceDumpLink} = require('planUtils');
const {bootstrapEconomy, bootstrapExtensionSitesQueued} = require('bodyEconomic');

// Bucket for harvesters with no source yet. Source ids never collide with it.
const UNCLAIMED_KEY = '_unclaimed';

/** Nearest queued extension site within build range, bootstrap only. */
function extensionSiteInBuildRange(creep, room) {
    if (!room || !bootstrapExtensionSitesQueued(room)) return null;
    const sites = room.constructionSites || [];
    let best = null;
    let bestRange = Infinity;
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || s.structureType !== STRUCTURE_EXTENSION) continue;
        const r = creep.pos.getRangeTo(s);
        if (r <= 3 && r < bestRange) {
            best = s;
            bestRange = r;
        }
    }
    return best;
}

/**
 * Bootstrap only: spend carried energy on a queued extension site instead
 * of dropping it when the pad is full, or idling through regeneration.
 * Returns true when a build intent was issued.
 */
function tryBuildExtensionSite(creep, room) {
    if ((creep.store[RESOURCE_ENERGY] || 0) <= 0) return false;
    const site = extensionSiteInBuildRange(creep, room);
    if (!site) return false;
    return creep.build(site) === OK;
}

function homeHarvestersBySource(room) {
    if (room._shBySourceTick === Game.time) return room._shBySource;
    const map = Object.create(null);
    const creeps = room.myCreeps;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'stationaryHarvester') continue;
        const sid = (c.memory.other && c.memory.other.source) || c.memory.assignment;
        // Unassigned harvesters are listed too, so peers see them and they can claim.
        const key = sid || UNCLAIMED_KEY;
        const list = map[key] || (map[key] = []);
        list.push(c);
    }
    room._shBySourceTick = Game.time;
    room._shBySource = map;
    return map;
}

function homeHarvestersOnSource(room, sourceId) {
    if (!sourceId) return [];
    return homeHarvestersBySource(room)[sourceId] || [];
}

/** Records a claim in this tick's map so peers see it before the next scan. */
function noteHomeClaim(room, creep, sourceId) {
    const map = homeHarvestersBySource(room);
    const unclaimed = map[UNCLAIMED_KEY];
    if (unclaimed) {
        for (let i = unclaimed.length - 1; i >= 0; i--) {
            if (unclaimed[i].id === creep.id) unclaimed.splice(i, 1);
        }
    }
    const list = map[sourceId] || (map[sourceId] = []);
    for (let i = 0; i < list.length; i++) {
        if (list[i].id === creep.id) return;
    }
    list.push(creep);
}

/** Replacement is in position to take over: next to (or on) the pad, or in harvest range when there is no pad. */
function replacementInPosition(otherPos, sourcePos, padPos) {
    if (padPos) return otherPos.isNearTo(padPos) || otherPos.isEqualTo(padPos);
    return otherPos.getRangeTo(sourcePos) <= 1;
}

/**
 * True when a different, non-spawning peer on the source outlives this creep.
 * Checked before any pad/link/stand lookup so the common no-peer case is cheap.
 * Does not use a length shortcut: the per-tick map may lack this creep.
 */
function hasLongerLivedPeer(peers, creep, myTtl) {
    for (let i = 0; i < peers.length; i++) {
        const other = peers[i];
        if (!other || other.id === creep.id || other.spawning) continue;
        if ((other.ticksToLive || 0) > myTtl) return true;
    }
    return false;
}

/**
 * True when a different, non-spawning stationary harvester on the same source
 * outlives this creep. Scans room.myCreeps directly so a healthy parked creep
 * does not build the per-tick source map.
 */
function hasLongerLivedSourcePeer(room, creep, sourceId, myTtl) {
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.id === creep.id || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'stationaryHarvester') continue;
        const sid = (c.memory.other && c.memory.other.source) || c.memory.assignment;
        if (sid !== sourceId) continue;
        if ((c.ticksToLive || 0) > myTtl) return true;
    }
    return false;
}

function creepWorkParts(c) {
    if (!c) return 0;
    if (typeof c.getActiveBodyparts === 'function') return c.getActiveBodyparts(WORK) || 0;
    if (c.body) {
        let n = 0;
        for (let i = 0; i < c.body.length; i++) {
            const p = c.body[i];
            if (p && p.type === WORK && (!p.hits || p.hits > 0)) n++;
        }
        return n;
    }
    return 0;
}

function qualifiesAsReplacement(c, creep, sourceId, myTtl, myWork, source, stand) {
    if (!c || c.id === creep.id || c.spawning) return false;
    if ((c.ticksToLive || 0) <= myTtl) return false;
    if (c.memory) {
        if (c.memory.role && c.memory.role !== 'stationaryHarvester') return false;
        const sid = (c.memory.other && c.memory.other.source) || c.memory.assignment;
        if (sid && sid !== sourceId) return false;
    }
    if (!c.pos) return false;
    if (stand) {
        if (!replacementInPosition(c.pos, source.pos, stand)) return false;
    } else if (typeof c.pos.getRangeTo === 'function' && c.pos.getRangeTo(source.pos) > 1) return false;
    const work = creepWorkParts(c);
    if (work < myWork && work < 5) return false;
    return true;
}

function cheapReplacementCandidates(room, creep, source, stand) {
    const candidates = [];
    const seen = {};
    let available = false;
    let reliable = false;
    function add(c) {
        if (!c || !c.id || seen[c.id]) return;
        seen[c.id] = true;
        candidates.push(c);
        if (c.id === creep.id) reliable = true;
    }
    function addFound(found) {
        if (!found) return;
        if (Array.isArray(found)) {
            for (let i = 0; i < found.length; i++) add(found[i]);
        } else {
            add(found);
        }
    }
    const center = stand || (source && source.pos);
    if (!center) return {candidates, available, reliable};
    const lookType = typeof LOOK_CREEPS !== 'undefined' ? LOOK_CREEPS : 'creep';
    const tileKeys = {};
    const tiles = [];
    function addTile(x, y) {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const key = x + ',' + y;
        if (tileKeys[key]) return;
        tileKeys[key] = true;
        tiles.push([x, y]);
    }
    function addAround(pos) {
        if (!pos) return;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) addTile(pos.x + dx, pos.y + dy);
        }
    }
    addAround(center);
    if (source && source.pos) addAround(source.pos);
    if (creep.pos) addTile(creep.pos.x, creep.pos.y);
    if (room && typeof room.lookForAt === 'function') {
        available = true;
        for (let i = 0; i < tiles.length; i++) {
            addFound(room.lookForAt(lookType, tiles[i][0], tiles[i][1]));
        }
    }
    if (!reliable && typeof RoomPosition !== 'undefined') {
        const roomName = (room && room.name) || (creep.pos && creep.pos.roomName);
        for (let i = 0; i < tiles.length; i++) {
            const p = new RoomPosition(tiles[i][0], tiles[i][1], roomName);
            if (!p) continue;
            if (typeof p.checkForCreep === 'function') {
                available = true;
                add(p.checkForCreep());
            }
            if (typeof p.lookFor === 'function') {
                available = true;
                addFound(p.lookFor(lookType));
            }
        }
    }
    const existing = [stand, source && source.pos, creep.pos];
    for (let i = 0; i < existing.length; i++) {
        const p = existing[i];
        if (!p) continue;
        if (typeof p.checkForCreep === 'function') {
            available = true;
            add(p.checkForCreep());
        }
        if (typeof p.lookFor === 'function') {
            available = true;
            addFound(p.lookFor(lookType));
        }
    }
    for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].id === creep.id) candidates.splice(i, 1);
    }
    return {candidates, available, reliable};
}

function gameCreepCandidates(creep, source, stand) {
    const candidates = [];
    if (typeof Game === 'undefined' || !Game.creeps) return candidates;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c || c.id === creep.id || !c.pos) continue;
        if (stand) {
            if (!replacementInPosition(c.pos, source.pos, stand)) continue;
        } else if (typeof c.pos.getRangeTo === 'function' && c.pos.getRangeTo(source.pos) > 1) continue;
        candidates.push(c);
    }
    return candidates;
}

let padYields = 0;

class RoleStationaryHarvester {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (!this.creep.memory.other) this.creep.memory.other = {};
        if (this.recycleImmobileRecovery()) return;
        const bound = this.creep.memory.other.source && Game.getObjectById(this.creep.memory.other.source);
        if (!bound || bound.pos.roomName !== this.room.name) {
            this.creep.memory.other.source = undefined;
            this.creep.memory.assignment = undefined;
            this.creep.memory.onContainer = undefined;
            this.creep.memory.containerID = undefined;
        }
        if (this.buildBootstrapExtension()) return;
        if (this.tryParkedFastPath()) return;
        if (!this.creep.memory.other.source) this.findSource();
        // findSource can inherit nothing from an unassigned peer. Claim here so
        // no harvester reaches the yield/retarget/pad steps still unassigned.
        if (!this.creep.memory.other.source) this.claimUncoveredSource();
        this.retargetEmptyHomeSource();
        if (this.yieldPadToReplacement()) return;
        if (!this.creep.memory.other.source) return;
        if (this.parkedHarvest()) return;
        this.harvestSource();
    }

    /**
     * Keep harvesting until the replacement can actually take the tile.
     * Killing at spawn used to drop a 5W body for a reboot 1W still in tow.
     * Once the new creep is in harvest range with enough WORK, the old one
     * is only blocking the pad — the waiter sits ERR_FULL and never drops.
     */
    yieldPadToReplacement() {
        const creep = this.creep;
        if (creep.spawning) return false;
        // Bootstrap: never suicide a working harvester; the replacement waits.
        if (bootstrapEconomy(this.room)) return false;
        const sourceId = (creep.memory.other && creep.memory.other.source) || creep.memory.assignment;
        if (!sourceId) return false;
        const source = Game.getObjectById(sourceId);
        if (!source) return false;

        const myTtl = creep.ticksToLive || 0;
        // Healthy pad: skip the room.myCreeps census entirely. Only the final
        // 200 ticks run the full scan; before that, a replacement already in
        // position is detected from the pad/source tiles (or Game.creeps in
        // harnesses without tile lookups) so a ready replacement still takes
        // the pad promptly instead of waiting for the final window.
        if (myTtl >= 200) {
            const pad = Game.getObjectById(creep.memory.containerID)
                || (source.memory && source.memory.container && Game.getObjectById(source.memory.container));
            const link = cachedParkedLink(creep, source) || liveSourceDumpLink(source, this.room);
            const stand = (pad && pad.pos) || harvestStandPos(source, link);
            const cheap = cheapReplacementCandidates(this.room, creep, source, stand);
            const candidates = cheap.candidates;
            let gameHasSubject = false;
            if (!cheap.reliable && typeof Game !== 'undefined' && Game.creeps) {
                for (const name in Game.creeps) {
                    const c = Game.creeps[name];
                    if (c && c.id === creep.id) { gameHasSubject = true; break; }
                }
                if (gameHasSubject) {
                    const gc = gameCreepCandidates(creep, source, stand);
                    for (let i = 0; i < gc.length; i++) {
                        let seen = false;
                        for (let j = 0; j < candidates.length; j++) if (candidates[j].id === gc[i].id) seen = true;
                        if (!seen) candidates.push(gc[i]);
                    }
                }
            }
            if (cheap.available || gameHasSubject) {
                const myWork = creepWorkParts(creep);
                for (let i = 0; i < candidates.length; i++) {
                    if (!qualifiesAsReplacement(candidates[i], creep, sourceId, myTtl, myWork, source, stand)) continue;
                    padYields++;
                    creep.suicide();
                    return true;
                }
                return false;
            }
            // No tile/Game.creeps channel in this environment: fall through
            // to the cached source-map scan below.
        }
        // Healthy parked creep with no longer-lived peer on this source: nothing to yield.
        if (myTtl > 100 && !hasLongerLivedSourcePeer(this.room, creep, sourceId, myTtl)) return false;
        const peers = homeHarvestersOnSource(this.room, sourceId);
        if (!hasLongerLivedPeer(peers, creep, myTtl)) return false;
        const myWork = creep.getActiveBodyparts(WORK);
        const pad = Game.getObjectById(creep.memory.containerID)
            || (source.memory && source.memory.container && Game.getObjectById(source.memory.container));
        const link = cachedParkedLink(creep, source) || liveSourceDumpLink(source, this.room);
        const stand = (pad && pad.pos) || harvestStandPos(source, link);
        for (let i = 0; i < peers.length; i++) {
            const other = peers[i];
            if (!other || other.id === creep.id || other.spawning) continue;
            if ((other.ticksToLive || 0) <= myTtl) continue;
            if (!replacementInPosition(other.pos, source.pos, stand)) continue;
            const work = other.getActiveBodyparts(WORK);
            if (work < myWork && work < 5) continue;
            padYields++;
            creep.suicide();
            return true;
        }
        return false;
    }

    /**
     * Locked on a finished pad: harvest + dump from cached ids.
     * Link bind refreshes every 50 ticks so a pad that gains a link still
     * dumps. Unlock if the pad is gone or the creep is off the tile.
     */
    parkedHarvest() {
        if (!this.creep.memory.onContainer) return false;

        const source = Game.getObjectById(this.creep.memory.other.source);
        if (!source) return false;

        const container = Game.getObjectById(this.creep.memory.containerID);
        if (container && !container.hits) {
            this.creep.memory.containerID = undefined;
        }
        const liveContainer = container && container.hits ? container : null;
        if (!liveContainer) this.creep.memory.containerID = undefined;
        // A live container is the stand; skip live link/stand lookups on normal ticks.
        const link = cachedParkedLink(this.creep, source)
            || (liveContainer ? null : liveSourceDumpLink(source, this.room));
        const stand = (liveContainer && liveContainer.pos) || harvestStandPos(source, link);
        if (!stand || !this.creep.pos.isEqualTo(stand)) {
            this.creep.memory.onContainer = undefined;
            return false;
        }
        if (!liveContainer && !link) {
            this.creep.memory.onContainer = undefined;
            return false;
        }

        if (this.creep.memory.assignment !== this.creep.memory.other.source) {
            this.creep.memory.assignment = this.creep.memory.other.source;
        }
        if (!this.creep.memory.other.stationary) this.creep.memory.other.stationary = true;
        if (!this.creep.memory.other.linkCheck || !this.creep.memory.extensionsFound || Game.time % 50 === 0) {
            ensureParkedSetup(this.creep, source, liveContainer);
        }

        if (!source.energy) {
            onSourceEmpty(this.creep, source, liveContainer);
            return true;
        }

        // Transfer+harvest are different intents. Drop shares the transfer
        // intent, so only drop when deposit did not already queue one —
        // store does not update until end of tick. A dump link is the pad
        // now: never drop-mine beside it.
        const energy = this.creep.store[RESOURCE_ENERGY];
        const full = !this.creep.store.getFreeCapacity();
        if (energy) {
            const deposited = parkedDeposit(this.creep, source, liveContainer, full);
            if (full && !deposited && !link) {
                // Full carry + full pad: build a queued bootstrap extension
                // in range instead of dropping energy to decay on the pad.
                if (!tryBuildExtensionSite(this.creep, this.room)) this.creep.drop(RESOURCE_ENERGY);
                else return true;
            }
        }

        const harvestResult = this.creep.harvest(source);
        if (harvestResult === ERR_NOT_IN_RANGE) {
            this.creep.memory.onContainer = undefined;
            this.creep.memory.other.stationary = undefined;
            return false;
        }

        if (!energy && liveContainer && liveContainer.store && liveContainer.store[RESOURCE_ENERGY] > 0) {
            const dump = cachedParkedLink(this.creep, source) || link;
            if (dump && dump.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
                this.creep.withdraw(liveContainer, RESOURCE_ENERGY);
            }
        }
        return true;
    }

    /**
     * Fast path for a harvester locked on its pad with a valid source.
     * Yield check first, then parked harvest. Returns false to fall through
     * to the normal flow (parkedHarvest clears onContainer when off-stand).
     */
    tryParkedFastPath() {
        const creep = this.creep;
        if (!creep.memory.onContainer) return false;
        if (!creep.memory.other || !creep.memory.other.source) return false;
        if (this.yieldPadToReplacement()) return true;
        return this.parkedHarvest();
    }

    recycleImmobileRecovery() {
        if (this.creep.spawning || this.creep.memory.onContainer) return false;
        if (this.creep.hasActiveBodyparts(MOVE)) return false;
        if (this.creep.memory.towCreep) return false;
        // Bootstrap: never suicide a harvester while the room is still coming up.
        if (bootstrapEconomy(this.room)) return false;
        const sourceId = (this.creep.memory.other && this.creep.memory.other.source)
            || this.creep.memory.assignment;
        const source = sourceId && Game.getObjectById(sourceId);
        if (source && this.creep.pos.getRangeTo(source) <= 1) return false;
        let recovery = false;
        try {
            recovery = require('bodyHelpers').roomInSpawnRecovery(this.room);
        } catch (e) {
            return false;
        }
        if (!recovery) return false;
        this.creep.suicide();
        return true;
    }

    findSource() {
        if (!this.creep.findSource()) {
            // Use myCreeps — room.creeps includes hostiles
            const harvesters = this.room.myCreeps.filter(c => c.memory.role === 'stationaryHarvester' && c.id !== this.creep.id);
            let oldestHarvester;
            let oldestTtl = 500;
            for (let i = 0; i < harvesters.length; i++) {
                const h = harvesters[i];
                if (h.ticksToLive < oldestTtl) {
                    oldestTtl = h.ticksToLive;
                    oldestHarvester = h;
                } else if (!oldestHarvester && h.memory.other && h.memory.other.reboot) {
                    oldestHarvester = h;
                }
            }
            // No peer to inherit from: stay unassigned and let claimUncoveredSource pick a source.
            if (!oldestHarvester || !oldestHarvester.id) return;
            const inherited = oldestHarvester.memory.other && oldestHarvester.memory.other.source;
            if (!inherited) return;
            this.creep.memory.other.source = inherited;
            // Claim only. yieldPadToReplacement suicides the incumbent once this
            // creep is in harvest range with enough WORK to take the pad.
        }
        if (this.creep.memory.other.source) this.creep.memory.assignment = this.creep.memory.other.source;
    }

    /**
     * Two bodies on source A leaves source B idle for the hour (E57s11
     * sh1/2/2 h7/20). Walk to the empty source; A's incumbent covers A until TTL.
     */
    retargetEmptyHomeSource() {
        const creep = this.creep;
        if (creep.memory.onContainer) return;
        const sourceId = creep.memory.other && creep.memory.other.source;
        if (!sourceId) return;
        const sources = this.room.sources;
        if (!sources || sources.length < 2) return;
        const mySource = Game.getObjectById(sourceId);
        if (mySource && creep.pos.getRangeTo(mySource) <= 1) return;

        const claimedByOther = new Set();
        let mySourceStaffed = false;
        const bySource = homeHarvestersBySource(this.room);
        for (const sid in bySource) {
            claimedByOther.add(sid);
            if (sid !== sourceId) continue;
            const peers = bySource[sid];
            for (let i = 0; i < peers.length; i++) {
                const other = peers[i];
                if (!other || other.id === creep.id) continue;
                if (other.memory.onContainer) mySourceStaffed = true;
                else if (mySource && other.pos.getRangeTo(mySource) <= 1) mySourceStaffed = true;
            }
        }
        if (!mySourceStaffed) return;
        let free;
        for (let i = 0; i < sources.length; i++) {
            if (!claimedByOther.has(sources[i].id)) {
                free = sources[i];
                break;
            }
        }
        if (!free) return;
        creep.memory.other.source = free.id;
        creep.memory.assignment = free.id;
        creep.memory.onContainer = undefined;
        creep.memory.containerID = undefined;
        creep.memory.other.stationary = undefined;
    }

    /**
     * An unassigned harvester takes a home source in this room that no other
     * harvester holds. Yield, retarget and pad logic all need a source first.
     * Sources already held by any harvester are skipped, so nothing is double-claimed.
     */
    claimUncoveredSource() {
        const creep = this.creep;
        if (creep.memory.other.source) return false;
        const sources = this.room.sources || [];
        if (!sources.length) return false;
        const bySource = homeHarvestersBySource(this.room);
        let best = null;
        let bestRange = Infinity;
        for (let i = 0; i < sources.length; i++) {
            const s = sources[i];
            if (!s || !s.id) continue;
            const held = bySource[s.id];
            if (held && held.length) continue;
            const range = creep.pos.getRangeTo(s);
            if (range < bestRange) {
                best = s;
                bestRange = range;
            }
        }
        if (!best) return false;
        creep.memory.other.source = best.id;
        creep.memory.assignment = best.id;
        creep.memory.onContainer = undefined;
        creep.memory.containerID = undefined;
        creep.memory.other.stationary = undefined;
        noteHomeClaim(this.room, creep, best.id);
        return true;
    }

    /** Spend a full or regeneration-waiting carry on extensions before dropping it. */
    buildBootstrapExtension() {
        const creep = this.creep;
        if ((creep.store[RESOURCE_ENERGY] || 0) <= 0) return false;
        if (!bootstrapExtensionSitesQueued(this.room)) return false;
        const sourceId = (creep.memory.other && creep.memory.other.source) || creep.memory.assignment;
        const source = sourceId && Game.getObjectById(sourceId);
        const full = !creep.store.getFreeCapacity();
        if (!full && (!source || source.energy)) return false;
        return tryBuildExtensionSite(creep, this.room);
    }

    harvestSource() {
        const source = Game.getObjectById(this.creep.memory.other.source);
        if (!source) return;
        this.creep.memory.assignment = this.creep.memory.other.source;

        const container = cachedSourceContainer(this.creep, source, this.room);
        const dump = cachedParkedLink(this.creep, source) || liveSourceDumpLink(source, this.room);
        const site = !container && !dump && global.resolveSourceContainerSite
            ? global.resolveSourceContainerSite(source) : null;
        const standObj = container || site || (dump && harvestStandPos(source, dump));
        const standPos = standObj && standObj.pos ? standObj : standObj;
        if (standPos && !this.creep.pos.isEqualTo(standPos)) {
            this.creep.memory.onContainer = undefined;
        }

        if (!this.creep.memory.onContainer) {
            if (standPos) {
                if (this.creep.pos.isEqualTo(standPos)) {
                    // Lock only on a finished pad or a dump-link stand. A site
                    // has no hits; stay unlocked so regen ticks still build.
                    if (container || dump) {
                        this.creep.memory.onContainer = true;
                        ensureParkedSetup(this.creep, source, container);
                    } else this.creep.memory.other.stationary = true;
                } else {
                    const occupant = standPos.checkForCreep && standPos.checkForCreep();
                    const blocked = occupant && occupant.id !== this.creep.id;
                    if (blocked && !this.creep.pos.isNearTo(standPos)) {
                        harvestIfInRange(this.creep, source, container);
                        return this.creep.shibMove(standPos, {range: 1});
                    }
                    if (blocked) {
                        this.creep.memory.other.stationary = true;
                        harvestIfInRange(this.creep, source, container);
                        return;
                    }
                    // Empty pad: harvest this tick even if the 0-MOVE swap
                    // onto the tile is still waiting on a truck.
                    harvestIfInRange(this.creep, source, container);
                    return this.creep.shibMove(standPos, {range: 0});
                }
            } else if (this.creep.pos.getRangeTo(source) > 1) {
                return this.creep.shibMove(source);
            } else if (container || dump) {
                this.creep.memory.onContainer = true;
                ensureParkedSetup(this.creep, source, container);
            }
        }

        // Drones skip source pads through RCL2 / extension deficit. Finish the
        // site from harvest carry — regen-only build never ran because fill
        // emptied carry and idleFor skipped the empty window.
        if (!container && site && this.creep.pos.isEqualTo(site.pos)) {
            const carry = this.creep.store[RESOURCE_ENERGY] || 0;
            const sourceEnergy = source.energy;
            if (carry && (!sourceEnergy || !this.creep.store.getFreeCapacity())) {
                this.creep.build(site);
                const dropped = this.creep.pos.lookFor(LOOK_ENERGY)[0];
                if (dropped) this.creep.pickup(dropped);
                return;
            }
            if (!sourceEnergy) {
                const dropped = this.creep.pos.lookFor(LOOK_ENERGY)[0];
                if (dropped) {
                    this.creep.pickup(dropped);
                    return;
                }
                const regen = source.ticksToRegeneration || 1;
                this.creep.idleFor(Math.max(1, Math.min(5, regen)));
                return;
            }
        }

        if (!source.energy) {
            onSourceEmpty(this.creep, source, container);
            return;
        }

        // Full carry + full pad is ERR_FULL until a truck visits. Drop only
        // when deposit did not already queue a transfer (drop replaces it).
        let deposited = false;
        if (!this.creep.store.getFreeCapacity() && (container || dump || !site)) {
            deposited = depositEnergy(this.creep, source, container);
            if (!deposited && this.creep.store[RESOURCE_ENERGY] && !dump) {
                if (tryBuildExtensionSite(this.creep, this.room)) return;
                this.creep.drop(RESOURCE_ENERGY);
            }
        }

        const harvestResult = this.creep.harvest(source);
        if (harvestResult === ERR_NOT_IN_RANGE) {
            const moveTo = standPos || container || (dump && harvestStandPos(source, dump))
                || global.resolveSourceContainerSite(source);
            if (moveTo) this.creep.shibMove(moveTo, {range: 0});
            this.creep.memory.onContainer = undefined;
            return;
        }
        if (harvestResult === OK) {
            this.creep.memory.other.stationary = true;
        }

        // Transfer/withdraw is a different intent — never skip harvest for it.
        if (!deposited && this.creep.store[RESOURCE_ENERGY]) {
            if (container || dump || !site) depositEnergy(this.creep, source, container);
        } else if (!this.creep.store[RESOURCE_ENERGY] && container && container.store[RESOURCE_ENERGY] > 0) {
            const link = sourceDumpLink(this.room, source, container);
            if (link && link.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
                this.creep.withdraw(container, RESOURCE_ENERGY);
            }
        }
    }
}

function cachedSourceContainer(creep, source, room) {
    const id = creep.memory.containerID
        || (source.memory && (source.memory.container || source.memory.containerID));
    if (id) {
        const obj = Game.getObjectById(id);
        if (obj && obj.structureType === STRUCTURE_CONTAINER && obj.store && obj.pos.isNearTo(source)) {
            if (!creep.memory.containerID) creep.memory.containerID = obj.id;
            return obj;
        }
        creep.memory.containerID = undefined;
    }
    const resolved = global.resolveSourceContainer(source, room);
    if (resolved) creep.memory.containerID = resolved.id;
    return resolved;
}

function ensureParkedSetup(creep, source, container) {
    if (!creep.memory.other) creep.memory.other = {};
    bindSourceLink(creep, source, container);
    if (!creep.memory.extensionsFound) extensionFiller(creep);
}

function cachedParkedLink(creep, source) {
    let id = creep.memory.link || (source && source.memory && source.memory.link);
    if (!id) return null;
    const roomMem = creep.room.memory;
    if (roomMem && id === roomMem.hubLink) {
        if (creep.memory.link === id) creep.memory.link = undefined;
        if (source && source.memory && source.memory.link === id) source.memory.link = undefined;
        id = creep.memory.link || (source && source.memory && source.memory.link);
        if (!id || id === roomMem.hubLink) return null;
    }
    const link = Game.getObjectById(id);
    if (!link || link.structureType !== STRUCTURE_LINK) {
        creep.memory.link = undefined;
        if (source && source.memory && source.memory.link === id) source.memory.link = undefined;
        return null;
    }
    return link;
}

function parkedDeposit(creep, source, container, allowContainer) {
    if (creep.memory.nearbyFill && creep.memory.nearbyFill.length) {
        if (creep.opportunisticFill()) return true;
    }
    const link = cachedParkedLink(creep, source);
    if (link && link.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        return creep.transfer(link, RESOURCE_ENERGY) === OK;
    }
    if (allowContainer && container && container.store && container.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        return creep.transfer(container, RESOURCE_ENERGY) === OK;
    }
    return false;
}

function sourceDumpLink(room, source, container) {
    const linkId = source && source.memory && source.memory.link;
    if (!linkId || linkId === room.memory.hubLink) return null;
    const link = Game.getObjectById(linkId);
    if (link && isSourceDumpLink(room, source, link, container)) return link;
    return null;
}

function bindSourceLink(creep, source, container) {
    // Re-scan every 50 ticks so a pad that gains a link still dumps.
    if (creep.memory.other && creep.memory.other.linkCheck && Game.time % 50 !== 0) return;
    let link = source.memory ? Game.getObjectById(source.memory.link) : undefined;
    if (link && !isSourceDumpLink(creep.room, source, link, container)) {
        link = undefined;
        source.memory.link = undefined;
        creep.memory.link = undefined;
    }
    if (!link) {
        link = liveSourceDumpLink(source, creep.room);
    }
    if (!link) {
        const origin = (container && container.pos) || (source && source.pos);
        const nearby = origin && origin.findInRange
            ? origin.findInRange(creep.room.links || [], container ? 1 : 2)
            : [];
        for (let i = 0; i < nearby.length; i++) {
            if (isSourceDumpLink(creep.room, source, nearby[i], container)) {
                link = nearby[i];
                if (source.memory) source.memory.link = link.id;
                break;
            }
        }
    }
    if (link) {
        creep.memory.link = link.id;
        if (source.memory) source.memory.link = link.id;
    }
    creep.memory.other.linkCheck = true;
}

function onSourceEmpty(creep, source, container) {
    const dump = liveSourceDumpLink(source, creep.room);
    const damaged = !dump && container && container.hits && container.hits < container.hitsMax;
    if (damaged) {
        if (creep.store[RESOURCE_ENERGY]) {
            creep.repair(container);
            return;
        }
        if (container.store && container.store[RESOURCE_ENERGY]) {
            creep.withdraw(container, RESOURCE_ENERGY);
            return;
        }
    }
    // Bootstrap: a queued extension in build range outranks depositing or
    // idling through regeneration. Full carry + empty source otherwise
    // idles here while extensions stay unbuilt.
    if (creep.store[RESOURCE_ENERGY] && bootstrapExtensionSitesQueued(creep.room)
        && tryBuildExtensionSite(creep, creep.room)) {
        return;
    }
    if (creep.store[RESOURCE_ENERGY]) {
        depositEnergy(creep, source, container);
        return;
    }
    const link = sourceDumpLink(creep.room, source, container);
    if (link && link.store.getFreeCapacity(RESOURCE_ENERGY) > 0
        && container && container.store && container.store[RESOURCE_ENERGY] > 0) {
        creep.withdraw(container, RESOURCE_ENERGY);
        return;
    }
    if (!damaged) {
        if (!creep.memory.onContainer && (!source || creep.pos.getRangeTo(source) > 1)) return;
        const regen = source.ticksToRegeneration || 1;
        // Bootstrap: recheck soon instead of sleeping through the whole
        // regen window; the next ticks can deposit/build/pick up drops.
        const wait = bootstrapEconomy(creep.room) ? Math.min(regen, 10) : regen;
        creep.idleFor(Math.max(1, wait));
    }
}

function harvestIfInRange(creep, source, container) {
    if (!source || creep.pos.getRangeTo(source) > 1) return false;
    if (!source.energy) return true;
    if (!creep.store.getFreeCapacity()) {
        const deposited = depositEnergy(creep, source, container);
        if (!deposited && creep.store[RESOURCE_ENERGY]) {
            const dump = cachedParkedLink(creep, source) || liveSourceDumpLink(source, creep.room);
            if (!dump && !tryBuildExtensionSite(creep, creep.room)) creep.drop(RESOURCE_ENERGY);
        }
        return true;
    }
    creep.harvest(source);
    return true;
}

// Dump carry into link / adjacent spawn / container. No work intent — harvest owns that.
function depositEnergy(creep, source, container) {
    if (!source) source = Game.getObjectById(creep.memory.other && creep.memory.other.source);
    if (!container && source) container = cachedSourceContainer(creep, source, creep.room);

    if (extensionFiller(creep)) return true;

    const link = sourceDumpLink(creep.room, source, container)
        || cachedParkedLink(creep, source)
        || liveSourceDumpLink(source, creep.room);
    if (link && link.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        if (source.memory) source.memory.link = link.id;
        return creep.transfer(link, RESOURCE_ENERGY) === OK;
    }
    if (source && source.memory && source.memory.link && !link) {
        source.memory.link = undefined;
        creep.memory.link = undefined;
    }

    if (container && container.store && container.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        return creep.transfer(container, RESOURCE_ENERGY) === OK;
    }
    return false;
}

function isSourceDumpLink(room, source, link, container) {
    if (!link || (link.isActive && !link.isActive())) return false;
    if (room.memory.hubLink && link.id === room.memory.hubLink) return false;
    if (!harvestStandPos(source, link)) return false;
    if (room.memory.controllerLink && link.id === room.memory.controllerLink) {
        return !!(source && room.controller && source.pos.getRangeTo(room.controller) <= 2);
    }
    return true;
}

function extensionFiller(creep) {
    if (!creep.memory.extensionsFound) {
        creep.memory.extensionsFound = true;
        const container = Game.getObjectById(creep.memory.containerID) || creep;
        const nearby = [];
        const spawns = creep.room.spawns || [];
        for (let i = 0; i < spawns.length; i++) nearby.push(spawns[i]);
        const exts = creep.room.extensions || [];
        for (let i = 0; i < exts.length; i++) nearby.push(exts[i]);
        const extension = container.pos.findInRange(nearby, 1);
        const ids = [];
        for (let i = 0; i < extension.length; i++) {
            if (extension[i] && extension[i].id) ids.push(extension[i].id);
        }
        creep.memory.nearbyFill = ids;
        return false;
    }
    if (creep.memory.nearbyFill && creep.memory.nearbyFill.length && creep.opportunisticFill()) return true;
    return false;
}

profiler.registerClass(RoleStationaryHarvester, 'StationaryHarvester');
RoleStationaryHarvester.padYields = () => padYields;
module.exports = RoleStationaryHarvester;
