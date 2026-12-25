/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote / transit road crew only. Owned-room roads are planned by placeOwnedRoads
 * and built by drones — this role never targets the colony room.
 */

const profiler = require("tools.profiler");
const {
    setRoadsBuiltFlag,
    ensureSourceContainerSite,
    roomHasUnbuiltSourcePad,
    sourceHasBuiltContainer
} = require('planUtils');
const {getCreepCount} = require('spawnCounts');
const {
    skGuardRoom,
    getMiningRouteRooms,
    skGuardBlocksWork,
    remoteCombatBlocksMining,
    remoteEconomySuspended,
    civilianShouldFlee
} = require('remoteMining');
const {travelRouteHops} = require('pathRoute');

let _remoteBudget = null;
let _remoteBudgetLoaded = false;

/**
 * True while the remote is parked by a floor verdict (energy-per-CPU or dead window).
 * Shared predicate from remoteBudget, loaded lazily and cached to avoid a require
 * cycle and per-tick require cost.
 */
function floorParked(roomName) {
    if (!roomName) return false;
    if (!_remoteBudgetLoaded) {
        _remoteBudgetLoaded = true;
        try {
            _remoteBudget = require('remoteBudget');
        } catch (e) {
            _remoteBudget = null;
        }
    }
    if (!_remoteBudget || typeof _remoteBudget.floorParked !== 'function') return false;
    try {
        return !!_remoteBudget.floorParked(roomName);
    } catch (e) {
        return false;
    }
}

const ROAD_SKIP_TICKS = 300;

// Placeholder: idle ticks at the colony with no work before a builder recycles.
// Tune from measured wait times.
const NO_WORK_RECYCLE_TICKS = 300;

const SCAN_INTERVAL = 5;
const REMOTE_BUILDER_ROLES = ['remoteBuilder', 'roadBuilder'];

const {
    isColonyRoadRoom,
    pickRoadWorkRoom,
    colonyNeedsRoadWork,
    remoteBuildersNeeded,
    tryPlaceNextRemoteRoad,
    canPlaceRemoteRoadSite,
    countRoadConstructionSites,
    remoteRoomNeedsRoadWork,
    isRemoteRoadPlanComplete,
    syncRemoteRoadBuiltFlag,
    clearRemoteRoadVerifyCache,
    dropColonyRoadWorkRoom,
} = require('planRoads');

class RoleRemoteBuilder {
    constructor(creep) {
        this.creep = creep;
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.creep.memory.other) this.creep.memory.other.stationary = undefined;
        // Idle-reuse preemption (role level), mirrored from main.colony so a
        // direct role tick behaves the same: if this builder was handed
        // a job in another room but is already in its assigned work
        // room with usable energy, stay and spend the energy here.
        // Partial energy counts. Colony normally clears _reuseTo first;
        // doing it here too keeps a direct role tick from walking away
        // from live work in its assigned room.
        if (this.creep.memory._reuseTo && this.creep.store
            && this.creep.store[RESOURCE_ENERGY] > 0) {
            const hereName = this.creep.room && this.creep.room.name;
            const siteRoom = this.creep.memory.sitePos && this.creep.memory.sitePos.roomName;
            if (hereName && (this.creep.memory.destination === hereName
                || (this.creep.memory.other && this.creep.memory.other.roadRoom === hereName)
                || (this.creep.memory.constructionSite && siteRoom === hereName)
                || this.creep.memory._reuseWorkRoom === hereName)) {
                delete this.creep.memory._reuseTo;
                delete this.creep.memory._reuseWorkRoom;
                if (this.creep.memory.recycling) this.creep.memory.recycling = undefined;
                this.creep.memory.working = true;
                if ((this.creep.memory.role === 'remoteBuilder' || this.creep.memory.role === 'roadBuilder')
                    && this.creep.memory.destination !== hereName) {
                    this.creep.memory.destination = hereName;
                }
            }
        }
        if (civilianShouldFlee(this.creep)) {
            // Only skip the room we are actually fleeing. Calling fleeHome()
            // every tick at home refreshed skRoadSkip forever while damaged.
            const hereName = this.creep.room.name;
            if (hereName !== this.creep.memory.colony) this.skipWorkRoom(hereName);
            this.creep.memory.task = undefined;
            this.creep.memory.constructionSite = undefined;
            if (!this.creep.memory.other) this.creep.memory.other = {};
            this.creep.memory.other.source = undefined;
            this.creep.memory.harvest = undefined;
            delete this.creep.memory.energyDestination;
            this.creep.fleeHome(true);
            return;
        }
        // Floor parking is authoritative: a parked remote gets no builder work.
        // Clear any stored destination/site/placement before acting on it, then
        // return home or pick another eligible room.
        const colonyName = this.creep.memory.colony;
        const hereName = this.creep.room.name;
        if (hereName !== colonyName && floorParked(hereName)) {
            this.skipWorkRoom(hereName);
            this.releaseRoom(this.creep.room);
            this.creep.memory.task = undefined;
            this.creep.memory.harvest = undefined;
            delete this.creep.memory.energyDestination;
            this.creep.say('Home', true);
            this.travelTo(colonyName);
            return;
        }
        const parkedDest = this.creep.memory.destination;
        if (parkedDest && parkedDest !== colonyName && floorParked(parkedDest)) {
            this.skipWorkRoom(parkedDest);
            this.releaseRoom({name: parkedDest});
        }
        const parkedSiteRoom = this.creep.memory.sitePos && this.creep.memory.sitePos.roomName;
        if (parkedSiteRoom && parkedSiteRoom !== colonyName && floorParked(parkedSiteRoom)) {
            this.skipWorkRoom(parkedSiteRoom);
            this.creep.memory.constructionSite = undefined;
            this.creep.memory.task = undefined;
            this.creep.memory.sitePos = undefined;
            this.creep.memory.targetHits = undefined;
        }
        const parkedRoadRoom = this.creep.memory.other && this.creep.memory.other.roadRoom;
        if (parkedRoadRoom && parkedRoadRoom !== colonyName && floorParked(parkedRoadRoom)) {
            this.skipWorkRoom(parkedRoadRoom);
            this.creep.memory.other.roadRoom = undefined;
        }
        if (this.creep.room.controller && this.creep.room.controller.my) {
            const skip = this.creep.memory.skRoadSkip;
            if (skip && !this.workRoomBlocked(skip)) {
                this.creep.memory.skRoadSkip = undefined;
                this.creep.memory.skRoadSkipUntil = undefined;
            }
        }
        const here = this.creep.room;
        if (here.memory.sk || (INTEL[here.name] && INTEL[here.name].sk)) {
            const dest = this.creep.memory.destination;
            const site = this.getActiveConstructionSite();
            const sitePos = site && site.pos;
            if (dest === here.name && (this.creep.skThreatNear(this.creep.pos)
                || (sitePos && this.creep.skThreatNear(sitePos)))) {
                this.skipWorkRoom(here.name);
                this.releaseRoom(here);
                return;
            }
            if (this.creep.skSafety({keepMoving: true})) return;
        }

        const dest = this.creep.memory.destination;
        const colony = this.creep.memory.colony;
        if (dest && dest !== colony && this.workRoomBlocked(dest)) {
            this.skipWorkRoom(dest);
            this.releaseRoom({name: dest});
            if (here.name !== colony && (remoteCombatBlocksMining(here.name) || remoteEconomySuspended(dest))) {
                this.creep.fleeHome(true);
                return;
            }
        }

        if (!this.creep.memory.working) {
            this.getEnergy();
        } else {
            this.doWork();
        }
    }

    getEnergy() {
        const here = this.creep.room;
        const colony = this.creep.memory.colony;
        const padSite = here.name !== colony && roomHasUnbuiltSourcePad(here);
        const atColony = here.name === colony;

        const energy = this.creep.store[RESOURCE_ENERGY];
        // Partial energy in the assigned work room is spent there, not on a harvest.
        // Assigned means destination, recorded road room, a live site in
        // this room, or a work room preserved across an idle-reuse handoff.
        const siteRoomHere = this.creep.memory.sitePos && this.creep.memory.sitePos.roomName;
        const preservedWorkHere = here.name !== colony
            && this.creep.memory._reuseWorkRoom === here.name;
        const workHere = here.name !== colony
            && (this.creep.memory.destination === here.name
                || (this.creep.memory.other && this.creep.memory.other.roadRoom === here.name)
                || (this.creep.memory.constructionSite && siteRoomHere === here.name)
                || preservedWorkHere);
        // Any carry is enough to spend on a live pad, on assigned work, or to leave home for a job.
        if (this.creep.isFull || (energy && padSite) || (energy && workHere)
            || (energy && atColony && this.hasReadyWorkRoom())) {
            this.creep.memory.working = true;
            if (preservedWorkHere) this.creep.memory.destination = here.name;
            delete this.creep.memory.energyDestination;
            delete this.creep.memory.noWorkSince;
            delete this.creep.memory._reuseTo;
            delete this.creep.memory._reuseWorkRoom;
            return;
        }
        this.creep.memory.constructionSite = undefined;
        this.creep.memory.task = undefined;

        if (atColony && !this.hasReadyWorkRoom()) {
            delete this.creep.memory.energyDestination;
            if (this.recycleIfSurplus()) return;
            this.idleAtColony(5);
            return;
        }

        if (atColony && colonyStorageCrowded(here, this.creep)) {
            delete this.creep.memory.energyDestination;
            if (this.recycleIfSurplus()) return;
            this.idleAtColony(3);
            return;
        }

        if (this.creep.memory.energyDestination) {
            this.creep.say('Energy!', true);
            this.creep.withdrawResource();
            return;
        }

        if (this.pickupPadDrops()) return;

        // Prefer storage / containers / drops. Do not compete with remote harvesters.
        if (!this.creep.memory.harvest && this.creep.locateEnergy()) {
            this.creep.say('Energy!', true);
            this.creep.withdrawResource();
            return;
        }

        // Unbuilt pad: wait for the next drop instead of stripping the source
        // or walking home with an empty store.
        if (padSite) {
            this.creep.memory.harvest = undefined;
            waitOffHub(this.creep, 2);
            return;
        }

        const colonyRoom = Game.rooms[colony];
        const colonyLevel = (colonyRoom && colonyRoom.level) || 0;
        // RCL7+: never strip sources. Stay in the work room for drops instead
        // of walking home — that stacked the crew on the hub.
        if (colonyLevel >= 7
            || (here.controller && here.controller.my && here.level >= 3)) {
            this.creep.memory.harvest = undefined;
            if (atColony) {
                if (this.recycleIfSurplus()) return;
                this.idleAtColony(5);
                return;
            }
            this.creep.idleFor(5);
            return;
        }

        this.creep.memory.harvest = true;
        if (!this.creep.memory.other) this.creep.memory.other = {};
        let source = Game.getObjectById(this.creep.memory.other.source) || this.creep.pos.getClosestSource();
        if (source) {
            this.creep.say('Harvest!', true);
            this.creep.memory.other.source = source.id;
            switch (this.creep.harvest(source)) {
                case ERR_NOT_IN_RANGE:
                    this.creep.memory.other.stationary = undefined;
                    this.creep.shibMove(source);
                    break;
                case ERR_NOT_ENOUGH_RESOURCES:
                    this.creep.memory.other.source = undefined;
                    break;
                case OK:
                    this.creep.memory.other.stationary = true;
                    break;
            }
        } else {
            // Do not clear destination — stay assigned while waiting for energy.
            delete this.creep.memory.harvest;
            if (!atColony) {
                // No pile or source here: go home to refill instead of waiting indefinitely.
                this.creep.say('Home', true);
                this.travelTo(colony);
                return;
            }
            waitOffHub(this.creep, 5);
        }
    }

    pickupPadDrops() {
        if (!roomHasUnbuiltSourcePad(this.creep.room)) return false;
        const pile = nearestUnbuiltPadDrop(this.creep);
        if (!pile) return false;
        this.creep.memory.energyDestination = pile.id;
        this.creep.memory.harvest = undefined;
        this.creep.say('Energy!', true);
        return this.creep.withdrawResource();
    }

    getActiveConstructionSite() {
        const id = this.creep.memory.constructionSite;
        if (!id) return null;
        const site = Game.getObjectById(id);
        if (!site) {
            this.creep.memory.constructionSite = undefined;
            this.creep.memory.task = undefined;
            this.creep.memory.sitePos = undefined;
            this.creep.memory.targetHits = undefined;
            return null;
        }
        return site;
    }

    shouldRunRoadScan() {
        const creep = this.creep;
        if (this.getActiveConstructionSite()) return true;
        const destination = creep.memory.destination;
        if (destination && creep.pos.roomName !== destination) return true;
        if (destination) {
            const room = Game.rooms[destination];
            if (room && countRoadConstructionSites(room) > 0) return true;
        }
        if (creep.memory.roadScanPhase === undefined) {
            creep.memory.roadScanPhase = creep.name.charCodeAt(creep.name.length - 1) % SCAN_INTERVAL;
        }
        return Game.time % SCAN_INTERVAL === creep.memory.roadScanPhase;
    }

    assignRoadConstructionWork() {
        if (!this.getActiveConstructionSite()) {
            this.creep.constructionWork('roads');
        }
    }

    doWork() {
        if (!this.creep.store[RESOURCE_ENERGY]) {
            this.creep.memory.working = undefined;
            return;
        }

        const colony = this.creep.memory.colony;
        let destination = this.creep.memory.destination;
        if (!destination && this.creep.memory.other
            && this.creep.memory.other.roadRoom === this.creep.room.name) {
            destination = this.creep.memory.other.roadRoom;
        }
        if (!destination && this.creep.memory.constructionSite
            && this.creep.memory.sitePos
            && this.creep.memory.sitePos.roomName === this.creep.room.name) {
            destination = this.creep.room.name;
        }
        if (this.creep.memory._reuseWorkRoom === this.creep.room.name
            && this.creep.room.name !== colony) {
            destination = this.creep.room.name;
            this.creep.memory.destination = destination;
            delete this.creep.memory._reuseTo;
            delete this.creep.memory._reuseWorkRoom;
        }
        // A live site in this room is the job, even if an idle-reuse
        // handoff overwrote destination with the queued room. Staying
        // here spends carried energy on work that remains in this room.
        if (this.creep.memory.constructionSite && this.creep.memory.sitePos
            && this.creep.memory.sitePos.roomName === this.creep.room.name
            && this.creep.room.name !== colony) {
            destination = this.creep.room.name;
            this.creep.memory.destination = destination;
            delete this.creep.memory._reuseTo;
            delete this.creep.memory._reuseWorkRoom;
        }
        // Partial energy in a room that still needs road work is spent
        // here (build or repair) instead of picking another work room.
        if ((!destination || destination === colony) && this.creep.pos.roomName !== colony
            && this.creep.store[RESOURCE_ENERGY] > 0
            && !floorParked(this.creep.pos.roomName)) {
            const hereRoom = this.creep.room;
            if (hereRoom && (roomHasUnbuiltSourcePad(hereRoom)
                || countRoadConstructionSites(hereRoom) > 0
                || nearestDecayingStructure(hereRoom, this.creep.pos))) {
                destination = this.creep.pos.roomName;
                this.creep.memory.destination = destination;
                if (!this.creep.memory.other) this.creep.memory.other = {};
                this.creep.memory.other.roadRoom = destination;
            }
        }
        if (destination && destination !== colony && this.workRoomBlocked(destination)) {
            this.skipWorkRoom(destination);
            this.releaseRoom({name: destination});
            destination = undefined;
        }
        if (!destination || destination === colony) {
            if (!this._droppedBlocked && !this.shouldRunRoadScan()) {
                waitOffHub(this.creep, SCAN_INTERVAL - 1);
                return;
            }
            if (!colonyNeedsRoadWork(colony)) {
                this.handleNoWork();
                return;
            }
            destination = this.pickDestination();
        }
        if (!destination) {
            this.handleNoWork();
            return;
        }
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.creep.memory.other.skRoom = skGuardRoom(colony, destination) || undefined;
        this.creep.memory.other.roadRoom = destination;

        // Keep an assigned dest-room site even if a same-room path stepped
        // through an exit. Clearing it here bounced the builder every trip.
        // A live site in the room the creep is standing in is also the job:
        // an idle-reuse handoff must not clear it and walk the builder away
        // from carried energy and remaining work in this room.
        const activeSite = this.getActiveConstructionSite();
        const siteRoom = (activeSite && activeSite.pos && activeSite.pos.roomName)
            || (this.creep.memory.sitePos && this.creep.memory.sitePos.roomName);
        if (activeSite && (siteRoom === destination || siteRoom === this.creep.pos.roomName)) {
            if (siteRoom === this.creep.pos.roomName && this.creep.pos.roomName !== colony) {
                destination = siteRoom;
                this.creep.memory.destination = siteRoom;
                delete this.creep.memory._reuseTo;
                delete this.creep.memory._reuseWorkRoom;
            }
            this.creep.builderFunction();
            return;
        }

        if (this.creep.pos.roomName !== destination) {
            // Never drop a site in the current room to travel elsewhere.
            if (siteRoom && siteRoom === this.creep.pos.roomName) {
                destination = siteRoom;
                this.creep.memory.destination = siteRoom;
            } else {
                this.creep.memory.constructionSite = undefined;
                this.creep.say('Roads', true);
                this.travelTo(destination);
                return;
            }
        }

        const room = this.creep.room;
        const context = this.getRoadContext(destination);
        if (!context) {
            this.releaseRoom({name: destination});
            return;
        }

        // Source pads unlock haul. Place before roads so constructionWork
        // can claim the site this tick.
        this.ensureSourcePads(room);

        // Build/repair an assigned site without replanning or placing.
        if (activeSite) {
            this.creep.builderFunction();
            return;
        }

        this.assignRoadConstructionWork();
        if (this.creep.memory.constructionSite) {
            this.creep.builderFunction();
            return;
        }

        if (this.tryPlaceRoadSites(room, colony, context)) {
            this.assignRoadConstructionWork();
            if (this.creep.memory.constructionSite) this.creep.builderFunction();
            return;
        }

        // Decayed roads/containers come before completion. Repair-only work
        // is otherwise idle, which let roads decay with no one repairing.
        if (this.repairDecayingStructure(room)) return;
        syncRemoteRoadBuiltFlag(room, colony, context);
        // Plan complete (no missing tiles / sites) — leave even if some roads need repair
        // so other remotes can get paved. Repair-only rooms are picked only when nothing
        // is missing empire-wide for this colony.
        if (isRemoteRoadPlanComplete(room, colony, context) && !roomHasUnbuiltSourcePad(room)) {
            this.markRoadsComplete(room);
            return;
        }

        if (roomHasUnbuiltSourcePad(room)
            || countRoadConstructionSites(room) > 0 || remoteRoomNeedsRoadWork(room, colony, context)) {
            this.creep.idleFor(2);
            return;
        }

        this.releaseRoom(room);
    }

    /**
     * Maintenance: repair the most decayed road/container in the work room.
     * Haulers no longer repair, so this is the only room-wide repair path.
     * The parked harvester covers the pad and nearby roads while empty.
     * Returns true when the creep is busy (moving or repairing).
     */
    repairDecayingStructure(room) {
        if (floorParked(room.name)) return false;
        const target = nearestDecayingStructure(room, this.creep.pos);
        if (!target) return false;
        if (this.creep.pos.getRangeTo(target) > 3) {
            this.creep.shibMove(target, {range: 3});
            return true;
        }
        this.creep.repair(target);
        return true;
    }

    travelTo(dest) {
        const colony = this.creep.memory.colony;
        const remote = dest === colony
            ? ((this.creep.memory.other && this.creep.memory.other.roadRoom) || this.creep.room.name)
            : dest;
        const route = colony ? getMiningRouteRooms(colony, remote) : [];
        travelRouteHops(this.creep, dest, route, {range: 20});
    }

    skipWorkRoom(roomName) {
        if (!roomName || roomName === this.creep.memory.colony) return;
        this.creep.memory.skRoadSkip = roomName;
        this.creep.memory.skRoadSkipUntil = Game.time + ROAD_SKIP_TICKS;
        this._droppedBlocked = true;
    }

    workRoomBlocked(roomName) {
        if (!roomName) return false;
        if (floorParked(roomName)) return true;
        if (remoteEconomySuspended(roomName)) return true;
        const colony = this.creep.memory.colony;
        if (skGuardBlocksWork(colony, roomName)) return true;
        return remoteCombatBlocksMining(roomName);
    }

    pickDestination() {
        const colony = this.creep.memory.colony;
        let skip = this.creep.memory.skRoadSkip;
        if (skip && this.creep.memory.skRoadSkipUntil && this.creep.memory.skRoadSkipUntil < Game.time) {
            skip = undefined;
            this.creep.memory.skRoadSkip = undefined;
            this.creep.memory.skRoadSkipUntil = undefined;
        }
        const destination = pickRoadWorkRoom(colony, this.creep.name, skip);
        if (destination && floorParked(destination)) {
            this.skipWorkRoom(destination);
            return undefined;
        }
        if (destination) {
            this.creep.memory.destination = destination;
            delete this.creep.memory.noWorkSince;
            if (!this.creep.memory.other) this.creep.memory.other = {};
            this.creep.memory.other.skRoom = skGuardRoom(colony, destination) || undefined;
            this.creep.memory.other.roadRoom = destination;
        }
        return destination;
    }

    ensureSourcePads(room) {
        if (floorParked(room.name)) return;
        const sources = room.sources || [];
        for (let i = 0; i < sources.length; i++) {
            ensureSourceContainerSite(sources[i], room);
        }
    }

    tryPlaceRoadSites(room, colony, context) {
        if (floorParked(room.name)) return false;
        if (!this.creep.store[RESOURCE_ENERGY] || !canPlaceRemoteRoadSite(room)) return false;
        return tryPlaceNextRemoteRoad(room, colony, context);
    }

    hasReadyWorkRoom() {
        let destination = this.creep.memory.destination;
        const colony = this.creep.memory.colony;
        if (destination && destination !== colony && this.workRoomBlocked(destination)) {
            this.skipWorkRoom(destination);
            this.releaseRoom({name: destination});
            destination = undefined;
        }
        if (!destination || destination === colony) {
            destination = this.pickDestination();
        }
        return !!(destination && destination !== colony && !this.workRoomBlocked(destination));
    }

    handleNoWork() {
        const colony = this.creep.memory.colony;
        this.creep.memory.destination = undefined;
        this.creep.memory.constructionSite = undefined;

        if (this.creep.pos.roomName !== colony) {
            this.creep.say('Home', true);
            this.travelTo(colony);
            return;
        }

        if (this.recycleIfSurplus()) return;
        this.idleAtColony(10);
    }

    /**
     * Idles at the colony. Once the creep has waited longer than
     * NO_WORK_RECYCLE_TICKS with no work, it recycles so the spawner can
     * replace it when work returns. Returns true when the creep was recycled.
     */
    idleAtColony(ticks) {
        const memory = this.creep.memory;
        if (memory.noWorkSince === undefined) memory.noWorkSince = Game.time;
        if (Game.time - memory.noWorkSince >= NO_WORK_RECYCLE_TICKS) {
            this.creep.recycleCreep();
            return true;
        }
        waitOffHub(this.creep, ticks);
        return false;
    }

    /**
     * Recycles this creep when live remote builders exceed the colony's need.
     * Returns true when the creep was sent to recycle.
     */
    recycleIfSurplus() {
        const colony = this.creep.memory.colony;
        const liveCount = REMOTE_BUILDER_ROLES.reduce(
            (n, role) => n + getCreepCount(undefined, role, undefined, undefined, colony),
            0
        );
        if (liveCount > remoteBuildersNeeded(colony)) {
            this.creep.recycleCreep();
            return true;
        }
        return false;
    }

    markRoadsComplete(room) {
        setRoadsBuiltFlag(room, true);
        const intel = INTEL[room.name];
        // Verified clean: close any invisible-decay verify window.
        if (intel) intel.roadSweepUntil = undefined;
        clearRemoteRoadVerifyCache(room.name);
        this.releaseRoom(room);
        const claimants = intel && intel.remoteRoom;
        if (claimants) {
            for (let i = 0; i < claimants.length; i++) {
                if (INTEL[claimants[i]]) INTEL[claimants[i]].refreshRemotes = true;
            }
        }
    }

    releaseRoom(room) {
        if (room) dropColonyRoadWorkRoom(room.name);
        this.creep.memory.destination = undefined;
        this.creep.memory.constructionSite = undefined;
    }

    getRoadContext(roomName) {
        const colony = this.creep.memory.colony;
        const info = isColonyRoadRoom(roomName, colony);
        if (!info) return null;
        return info.type === 'transit'
            ? {type: 'transit', remote: info.remote}
            : {type: 'remote'};
    }
}

const DECAY_REPAIR_RATIO = 0.75;

/** Lowest-hits road or container below DECAY_REPAIR_RATIO in the room. */
function nearestDecayingStructure(room, pos) {
    let best = null;
    let bestRatio = 1;
    const candidates = [].concat(room.roads || [], room.containers || []);
    for (let i = 0; i < candidates.length; i++) {
        const s = candidates[i];
        if (!s || !s.hitsMax) continue;
        const ratio = s.hits / s.hitsMax;
        if (ratio >= DECAY_REPAIR_RATIO) continue;
        if (!best || ratio < bestRatio) {
            best = s;
            bestRatio = ratio;
        }
    }
    return best;
}

function colonyStorageCrowded(room, self) {
    const storage = room.storage || room.terminal;
    if (!storage || !storage.pos) return false;
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.id === self.id || !c.memory) continue;
        const role = c.memory.role;
        if (role !== 'remoteBuilder' && role !== 'roadBuilder') continue;
        if (!c.memory.energyDestination) continue;
        if (c.pos.getRangeTo(storage) <= 3) return true;
    }
    return false;
}

function waitOffHub(creep, ticks) {
    if (creep.room && creep.room.controller && creep.room.controller.my
        && creep.parkOffBunkerTraffic && creep.parkOffBunkerTraffic(true)) {
        return true;
    }
    return creep.idleFor(ticks);
}

function nearestUnbuiltPadDrop(creep) {
    const room = creep.room;
    const piles = room.droppedEnergy;
    if (!piles || !piles.length) return null;
    const sources = room.sources || [];
    if (!sources.length) return null;
    let best = null;
    let bestR = 99;
    for (let i = 0; i < piles.length; i++) {
        const p = piles[i];
        if (!p.amount) continue;
        let nearPad = false;
        for (let s = 0; s < sources.length; s++) {
            const src = sources[s];
            if (!src || !src.pos) continue;
            if (sourceHasBuiltContainer(src, room)) continue;
            if (p.pos.getRangeTo(src) <= 2) {
                nearPad = true;
                break;
            }
        }
        if (!nearPad) continue;
        const d = creep.pos.getRangeTo(p);
        if (d < bestR) {
            best = p;
            bestR = d;
        }
    }
    return best;
}

profiler.registerClass(RoleRemoteBuilder, 'RemoteBuilder');
module.exports = RoleRemoteBuilder;
