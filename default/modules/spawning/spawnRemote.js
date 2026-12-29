/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote mining spawn queue and helpers.
 *
 * Hauler planning lives in spawnRemoteHaul.js, threat/patrol helpers in
 * spawnRemotePatrol.js, invader core clearing in spawnRemoteCoreClear.js, and
 * recovery staffing in spawnRemoteRecovery.js. This file keeps the queue
 * orchestration and re-exports the public API.
 */

const spawnState = require('spawnState');
const {getFlowContext, usableEnergyState} = require('spawnFlow');
const {getCreepCount, creepExpiringSoon, haulerCarryCapacity, getColonyRemoteCreepScan} = require('spawnCounts');
const {queueCreepIfNeeded, queueCreep, clearOpQueueRole, clearRoomRoleQueue} = require('spawnQueue');
const lowPower = require('module.lowPower');
const {
    routeHasBuiltRoads,
    remoteSourcePadBuilt,
    remoteHaulerMinCarry,
    remoteHaulerBodyCarry,
    haulerExpiringSoon,
    roomNeedsSpawnReboot,
    roomInSpawnRecovery,
    roomSpawnStarved,
    recoverySpawnEnergy,
    starveSpawnBudget,
    maxBodyNonMoveParts,
} = require('bodyHelpers');
const {remoteBuildersNeeded, colonyNeedsRoadWork} = require('planGeomRoads');
const remoteMining = require('remoteMining');
const {isFunnelRoom, empireHasRcl8Terminal} = require('module.colonyProfile');
const {
    HAUL_CAP_LOG_INTERVAL, haulCarryCap, fitHaulBody, logHaulCap, logHaulOverPlan,
} = require('./spawnRemoteHaulCap');

const {
    maxRemoteHarvesters, assignedRemoteSourceSet, mustStaffRemoteCount,
    spawnRemoteHarvesterCap, remoteHarvesterCountsTowardCap,
} = require('./spawnRemoteStaffing');
const {
    countQueuedHarvestersForAssigned, countQueuedRole, countQueuedHaulers, queuedHarvesterForSource,
    indexColonyQueue, countQueuedRoleFromIndex,
} = require('./spawnRemoteQueueCounts');
const periodicJobs = require('module.periodicJobs');
const {
    maxHaulersForSource, queuedHaulPlan, sourceHaulTally, sourceNeedsHaulerSpawn,
} = require('./spawnRemoteHaul');
const {
    handleThreatLevel, assignedRemoteNeedsPatrol, findAssignedRemoteThreat,
} = require('./spawnRemotePatrol');
const {queueLevelZeroCoreClears, handleInvaderCore} = require('./spawnRemoteCoreClear');
const {remoteRecoveryPlan, roomRemoteRecoveryView} = require('./spawnRemoteRecovery');








function countCappedRemoteHarvesters(roomName, assigned) {
    scanColonyRemoteCreeps();
    const scan = colonyRemoteCreepScan[roomName];
    if (!scan) return 0;
    let n = 0;
    for (let i = 0; i < scan.harvesters.length; i++) {
        if (remoteHarvesterCountsTowardCap(scan.harvesters[i], assigned)) n++;
    }
    return n;
}


function shouldDeprioritizeRemotes(room) {
    const {spareIncome, flowHealthy} = getFlowContext(room);
    const energyState = usableEnergyState(room);
    return energyState >= 3 && room.storage && flowHealthy && spareIncome >= 8;
}

function isSkRoom(roomName) {
    return remoteMining.isSkRoomName(roomName);
}

function skMiningAllowed(room) {
    return SK_MINING && room.level >= SK_MINING_LEVEL
        && (room.energyCapacityAvailable || 0) >= remoteMining.SK_ATTACKER_COST;
}

function noteSpent(tag, room, start) {
    if (typeof noteHot === 'function') noteHot(tag, room.name, Game.cpu.getUsed() - start);
}

/** Record the first gate that refused an SK room for a colony. Read-only diagnostics. */
function recordSkGate(colonyName, remoteName, gate) {
    if (!global._skGate) global._skGate = Object.create(null);
    global._skGate[colonyName + '|' + remoteName] = {gate: gate, tick: Game.time};
}

function ensureSkIntel(roomName) {
    if (!global.isSourceKeeperRoomName || !global.isSourceKeeperRoomName(roomName)) return;
    const old = INTEL[roomName];
    if (!INTEL[roomName]) INTEL[roomName] = {name: roomName};
    if (INTEL[roomName].sk) return;
    INTEL[roomName].sk = true;
    if (global.updateIntelIndex) global.updateIntelIndex(roomName, old, INTEL[roomName]);
}


function liveDoubleCovers(colonyName, sourceId) {
    if (!colonyName || !sourceId) return false;
    scanColonyRemoteCreeps();
    const scan = colonyRemoteCreepScan[colonyName];
    const harvesters = scan && scan.harvesters;
    if (!harvesters) return false;
    for (let i = 0; i < harvesters.length; i++) {
        const mem = harvesters[i].memory;
        const other = mem && mem.other;
        if (!other || !other.pair) continue;
        // Own slot: the count and expiry path handles it.
        if (mem.assignment === sourceId) continue;
        // switchSource swaps source and pair at runtime, so check both.
        if (other.pair === sourceId || other.source === sourceId) return true;
    }
    return false;
}

function sourceNeedsHarvester(colonyName, sourceId, destRoom) {
    if (queuedHarvesterForSource(colonyName, sourceId)) return false;
    if (liveDoubleCovers(colonyName, sourceId)) return false;
    const live = getCreepCount(undefined, 'remoteHarvester', destRoom, undefined, undefined, sourceId);
    if (live > 1) return false;
    if (live === 1) return creepExpiringSoon(undefined, 'remoteHarvester', destRoom, undefined, colonyName, sourceId);
    return true;
}





function hasSkAttackerCoverage(remoteName) {
    // Spawn workers only after the attacker is in dest. Live-but-spawning used
    // to park harvesters/haulers in the hallway until it arrived.
    return remoteMining.hasSkAttackerOnSite(remoteName)
        && !remoteMining.skCombatBlocksMining(remoteName);
}

function skTowersOrCombatBlock(remoteName) {
    return remoteMining.skCombatBlocksMining(remoteName);
}

/** 1-MOVE scouts die to SK strongholds / invader cores. Do not queue them in. */
function scoutBlockedByThreat(remoteName) {
    if (!remoteName) return false;
    if (remoteMining.coreBlocksRoom(remoteName).block) return true;
    if (remoteMining.skCombatBlocksMining(remoteName)) return true;
    return false;
}

function queuedSkRoom(entry) {
    if (!entry) return undefined;
    if (entry.other && entry.other.skRoom) return entry.other.skRoom;
    if (entry.other && entry.other.remoteRoom) return entry.other.remoteRoom;
    return entry.destination;
}

/** Pick up an SK room that shares an exit, even if a diagonal SK is already assigned. */
function ingestAdjacentSkRooms(room) {
    if (!skMiningAllowed(room)) return;
    const neighbors = roomExitValues(room.name);
    for (const neighbor of neighbors) {
        if (!isSkRoom(neighbor)) continue;
        if (!remoteMining.isAllowedSkRoom(room.name, neighbor)
            || remoteMining.allyHoldsRemote(neighbor)
            || remoteMining.isRemoteClaimedByOther(room.name, neighbor)) {
            recordSkGate(room.name, neighbor, 'ingestNotAllowedOrClaimed');
            remoteMining.dropRemoteFromColony(room.name, neighbor, 'skIngest');
            continue;
        }
        if (skTowersOrCombatBlock(neighbor)) {
            recordSkGate(room.name, neighbor, 'ingestCombatBlock');
            continue;
        }
        ensureSkIntel(neighbor);
        const have = remoteMining.getMiningRouteRecord(neighbor, room.name);
        if (!have) remoteMining.probeMiningRoute(room.name, neighbor, {allowLive: true});
        if (!colonyAlreadyIngestedRemote(room.name, neighbor)) ingestColonyRemoteSources(room, neighbor);
    }
}

function noteSkQueuePurge(colonyName, guard, reason) {
    try {
        const budget = require('remoteBudget');
        if (budget.noteSkRemoval) budget.noteSkRemoval(guard, reason, {colony: colonyName});
    } catch (e) { /* budget optional */
    }
}

function purgeUnguardedSkQueue(room) {
    const queue = CREEP_QUEUES[room.name];
    if (!queue) return;
    const assignedSk = remoteMining.getColonySkRooms(room.name);
    for (const key in queue) {
        const entry = queue[key];
        if (!entry) continue;
        const dest = queuedSkRoom(entry);
        if (!dest) continue;
        const guard = remoteMining.skGuardRoom(room.name, dest) || (isSkRoom(dest) ? dest : null);
        if (!guard || !isSkRoom(guard)) continue;
        if (assignedSk.length && assignedSk.indexOf(guard) === -1) {
            recordSkGate(room.name, guard, 'purgeNotAssigned');
            noteSkQueuePurge(room.name, guard, 'purgeNotAssigned');
            delete queue[key];
            continue;
        }
        if (entry.role === 'SKAttacker') {
            if (remoteMining.remotePersistentBlock(guard)) {
                recordSkGate(room.name, guard, 'purgePersistentBlock');
                noteSkQueuePurge(room.name, guard, 'purgePersistentBlock');
                delete queue[key];
            }
            else {
                try {
                    const budget = require('remoteBudget');
                    if (budget.netHeld(guard) || !budget.admit(guard)) {
                        noteSkQueuePurge(room.name, guard, 'purgeBudget');
                        delete queue[key];
                    }
                } catch (e) { /* budget optional */
                }
            }
            continue;
        }
        if (entry.role === 'scout') {
            if (skTowersOrCombatBlock(guard) || scoutBlockedByThreat(dest)) {
                noteSkQueuePurge(room.name, guard, 'purgeScoutBlocked');
                delete queue[key];
            }
            continue;
        }
        if (!remoteMining.SK_GUARD_DEPENDENT_ROLES.has(entry.role)) continue;
        if (hasSkAttackerCoverage(guard)) continue;
        // staffSkRoom queues miners beside the guard. Keep them while a guard
        // is alive or queued; skGuardBlocksWork holds them at home until it is
        // on site. Purging them here undid the staffing pass it just ran.
        if (!skTowersOrCombatBlock(guard)
            && (remoteMining.hasLiveSkAttacker(guard) || remoteMining.skReplacementInFlight('SKAttacker', guard))) {
            continue;
        }
        recordSkGate(room.name, guard, 'purgeNoAttackerCoverage');
        noteSkQueuePurge(room.name, guard, 'purgeNoAttackerCoverage');
        delete queue[key];
    }
}

function colonyAlreadyIngestedRemote(colonyName, rName) {
    const intel = INTEL[rName];
    const data = intel && intel.remoteSourceData;
    if (!data || !data.length) return false;
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return false;
    let n = 0;
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].room === rName) n++;
    }
    return n >= data.length;
}

function ingestColonyRemoteSources(colonyRoom, rName, options = {}) {
    refreshWorkStats.ingestCalls++;
    ensureSkIntel(rName);
    // A remote parked by netHeld (clearly negative measured net, energy-per-CPU
    // floor, or a CPU drop) is not re-papered by refresh or ingest. The probe
    // window reopens it. Exit-neighbor net parks are covered here too.
    let parked = false;
    try { parked = require('remoteBudget').netHeld(rName); } catch (e) { parked = false; }
    if (parked) {
        if (isSkRoom(rName)) remoteMining.noteSkGate(colonyRoom.name, rName, 'netHeld');
        return false;
    }
    if (isSkRoom(rName) && !remoteMining.isAllowedSkRoom(colonyRoom.name, rName)) {
        recordSkGate(colonyRoom.name, rName, 'ingestNotAllowedSk');
        return false;
    }
    const adjacent = options.adjacent || remoteMining.isExitNeighbor(colonyRoom.name, rName);
    if (adjacent) remoteMining.ensureAdjacentMiningRoute(colonyRoom.name, rName);

    const remoteIntel = INTEL[rName];
    if (!remoteIntel) {
        recordSkGate(colonyRoom.name, rName, 'ingestNoIntel');
        return false;
    }

    const rec = remoteMining.getMiningRouteRecord(rName, colonyRoom.name);
    if (!rec) {
        recordSkGate(colonyRoom.name, rName, 'ingestNoRouteRecord');
        return false;
    }

    if (remoteMining.allyHoldsRemote(rName)) {
        recordSkGate(colonyRoom.name, rName, 'ingestAllyHolds');
        return false;
    }
    if (adjacent) {
        const owner = remoteMining.pickColonyForAdjacentRemote(rName);
        if (owner !== colonyRoom.name) {
            recordSkGate(colonyRoom.name, rName, 'ingestAdjacentOwnerOther');
            return false;
        }
    } else if (remoteMining.isRemoteClaimedByOther(colonyRoom.name, rName)) {
        recordSkGate(colonyRoom.name, rName, 'ingestClaimedByOther');
        return false;
    }

    if (!ROOM_REMOTE_TARGETS[colonyRoom.name]) ROOM_REMOTE_TARGETS[colonyRoom.name] = [];
    const targets = ROOM_REMOTE_TARGETS[colonyRoom.name];

    let data = remoteIntel.remoteSourceData;
    if (adjacent && (!data || !data.length) && Game.rooms[rName]) {
        const vis = Game.rooms[rName];
        const sources = vis.sources || [];
        if (sources.length) {
            data = [];
            for (let i = 0; i < sources.length; i++) {
                data.push({
                    source: sources[i].id,
                    score: rec.estimateScore || 32,
                    colony: colonyRoom.name,
                });
            }
            remoteIntel.remoteSourceData = data;
        }
    }
    if (!data || !data.length) {
        // Ranked SK room: paper the room so the guard queues with civilians.
        // Source ids fill on first vision. Never admit the guard alone.
        if (isSkRoom(rName)) {
            if (!targets.some(s => s.room === rName)) {
                targets.push({room: rName, score: rec.estimateScore || 32});
            }
            remoteMining.claimRemoteForColony(colonyRoom.name, rName);
            return true;
        }
        recordSkGate(colonyRoom.name, rName, 'ingestNoSourceData');
        return false;
    }

    let added = false;
    let claimed = false;
    for (const sd of data) {
        if (targets.find(s => s.source === sd.source)) {
            claimed = true;
            continue;
        }

        let score = sd.colony === colonyRoom.name ? sd.score : rec.estimateScore;
        if (!adjacent) {
            if (!remoteMining.isRemoteSourceScoreAcceptable(colonyRoom.name, rName, score, {allowMissingEstimate: true})) {
                if (score === rec.estimateScore) {
                    recordSkGate(colonyRoom.name, rName, 'ingestScoreRejected');
                    continue;
                }
                score = rec.estimateScore;
                if (!remoteMining.isRemoteSourceScoreAcceptable(colonyRoom.name, rName, score, {allowMissingEstimate: true})) {
                    recordSkGate(colonyRoom.name, rName, 'ingestScoreRejected');
                    continue;
                }
            }
        } else if (!score) {
            score = rec.estimateScore || 32;
        }
        if (!remoteMining.isRemoteSourceWorthMining(colonyRoom, {room: rName, source: sd.source, score})) {
            recordSkGate(colonyRoom.name, rName, 'ingestNotWorthMining');
            continue;
        }
        if (!remoteMining.canIngestRemoteSource(colonyRoom, {room: rName, source: sd.source, score})) {
            recordSkGate(colonyRoom.name, rName, 'ingestCannotIngest');
            continue;
        }

        if (sd.colony !== colonyRoom.name) {
            sd.colony = colonyRoom.name;
            sd.score = score;
        }

        targets.push({room: rName, source: sd.source, score});
        added = true;
        claimed = true;
    }

    if (claimed) {
        remoteMining.claimRemoteForColony(colonyRoom.name, rName);
    }
    return added;
}

/**
 * High-score remotes without roads are blocked at RCL7+, but allow a single bootstrap
 * harvester so roads/builders can start (otherwise chicken-and-egg with remoteBuilder).
 */
function passesNoRoadSpawnGate(colonyRoom, sourceEntry) {
    if (remoteMining.isExitNeighbor(colonyRoom.name, sourceEntry.room)) return true;
    // SK / sector-center: already paying for the attacker. The one-bootstrap-per-room
    // gate left the far sources unstaffed until roads existed.
    if (remoteMining.isKeeperYieldRoom(sourceEntry.room)) return true;
    const ratio = typeof REMOTE_NO_ROAD_SCORE_RATIO !== 'undefined' ? REMOTE_NO_ROAD_SCORE_RATIO : 0.8;
    if (sourceEntry.score <= REMOTE_DISTANCE_MAX * ratio) return true;
    if (colonyRoom.level < 7) return true;
    if (routeHasBuiltRoads(colonyRoom.name, sourceEntry.room)) return true;
    if (colonyRoom.links && colonyRoom.links.length >= 2) return true;
    // Replacement of the existing bootstrap harvester must still pass.
    if (getCreepCount(undefined, 'remoteHarvester', sourceEntry.room, undefined, undefined, sourceEntry.source) === 1) {
        return true;
    }
    const liveOrQueued = getCreepCount(undefined, 'remoteHarvester', sourceEntry.room)
        || countQueuedRole(colonyRoom.name, 'remoteHarvester', sourceEntry.room);
    return !liveOrQueued;
}

/**
 * Drop leftover 1-MOVE remote-intel scouts. Operation scouts live on
 * targetRooms / auxiliaryTargets and stay queued.
 */
function purgeRemoteIntelScouts(room) {
    const queue = CREEP_QUEUES[room.name];
    if (!queue) return;
    for (const key in queue) {
        const entry = queue[key];
        if (!entry || entry.role !== 'scout') continue;
        const dest = entry.destination;
        if (dest && Memory.targetRooms && Memory.targetRooms[dest]) continue;
        if (dest && Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest]) continue;
        delete queue[key];
    }
}


/** Local harvest still wins on spawn priority. Energy state must not hide remotes. */
function roomReadyForRemotes(room) {
    if (!room.controller) return false;
    if (room.level < 2) return false;
    if (require('bodyHelpers').roomBootstrapping(room)) return false;
    if (roomNeedsSpawnReboot(room) || roomInSpawnRecovery(room)) return false;
    // Empire energy is dumping here — spend spawn on upgraders, not new remotes.
    if (isFunnelRoom(room) && empireHasRcl8Terminal()) return false;
    return true;
}

/** Exit neighbors ingest through the same estimator and admit gate as far remotes. */
function roomExitValues(roomName) {
    const exits = (typeof roomExits === 'function' ? roomExits(roomName) : Game.map.describeExits(roomName));
    if (!exits) return [];
    const out = [];
    for (const dir in exits) out.push(exits[dir]);
    return out;
}

function assignNeighborRemotes(room) {
    const neighbors = roomExitValues(room.name);
    if (!neighbors.length) return;
    const targets = ROOM_REMOTE_TARGETS[room.name] || [];
    for (const rName of neighbors) {
        if (!rName) continue;
        const owned = (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET)
            ? MY_ROOM_SET.has(rName)
            : (MY_ROOMS && MY_ROOMS.includes(rName));
        if (owned) continue;
        if (typeof roomStatus === 'function' && roomStatus(rName) === 'closed') continue;
        if (typeof roomStatus === 'function' && roomStatus(room.name) && roomStatus(rName) !== roomStatus(room.name)) {
            continue;
        }

        ensureSkIntel(rName);
        if (isSkRoom(rName) && !skMiningAllowed(room)) continue;
        if (isSkRoom(rName) && !remoteMining.isAllowedSkRoom(room.name, rName)) continue;

        if (remoteMining.allyHoldsRemote(rName)) {
            remoteMining.dropRemoteFromColony(room.name, rName, 'ally');
            continue;
        }

        const intel = INTEL[rName];
        if (intel && intel.owner && intel.owner !== MY_USERNAME) {
            remoteMining.dropRemoteFromColony(room.name, rName, 'owner');
            continue;
        }

        const owner = remoteMining.pickColonyForAdjacentRemote(rName);
        if (owner && owner !== room.name) {
            remoteMining.dropRemoteFromColony(room.name, rName, 'otherColony');
            continue;
        }
        if (!owner) continue;

        const foreignTicks = remoteMining.foreignReservationTicks(rName);
        if (foreignTicks >= 400) {
            remoteMining.dropRemoteFromColony(room.name, rName, 'foreignRes');
            continue;
        }

        let assigned = false;
        for (let i = 0; i < targets.length; i++) {
            if (targets[i] && targets[i].room === rName) {
                assigned = true;
                break;
            }
        }
        if (shouldSkipRemote(room, rName)) {
            if (assigned && remoteMining.adjacentPaperShouldDrop(room.name, rName)) {
                remoteMining.dropRemoteFromColony(room.name, rName, 'adjacentPaper');
            }
            continue;
        }
        if (assigned) continue;
        if (foreignTicks > 0) continue;
        if (remoteMining.colonyHomeHaulBacklogged(room)) continue;

        if (intel && intel.sources === 0) continue;
        if (!intel || !intel.sources) continue; // observer fills SK vision; not an SKAttacker scout

        remoteMining.ensureAdjacentMiningRoute(room.name, rName);
        remoteMining.trackRemoteRoom(rName, room);
        if (ingestColonyRemoteSources(room, rName, {adjacent: true})) continue;
        if (remoteMining.hasRemoteSourceDataForColony(room.name, rName)) continue;
    }
}

const REFRESH_CPU_CAP = 3;
const REFRESH_COLD_CPU_CAP = 5;
const REFRESH_CYCLE_CAP = 15;
const DISCOVERY_BATCH = 2;

let refreshTick = {tick: -1, start: 0};

function refreshIsCold() {
    let any = false;
    for (const name in refreshHeap) {
        const h = refreshHeap[name];
        if (!h) continue;
        any = true;
        // Only the first slice of a new heap is cold. Resume ticks use the 3 CPU cap.
        if (h.cold && !h.ready) return true;
    }
    return !any;
}

function refreshBudgetExhausted() {
    if (refreshTick.tick !== Game.time) {
        refreshTick = {tick: Game.time, start: Game.cpu.getUsed()};
    }
    const cap = refreshIsCold() ? REFRESH_COLD_CPU_CAP : REFRESH_CPU_CAP;
    return Game.cpu.getUsed() - refreshTick.start >= cap;
}

const refreshWorkStats = {
    ingestCalls: 0,
    queueWalks: 0,
    candidateLoops: 0,
    signatureSkips: 0,
    fullEvals: 0,
    indexBuilds: 0,
};

function resetRefreshWorkStats() {
    refreshWorkStats.ingestCalls = 0;
    refreshWorkStats.queueWalks = 0;
    refreshWorkStats.candidateLoops = 0;
    refreshWorkStats.signatureSkips = 0;
    refreshWorkStats.fullEvals = 0;
    refreshWorkStats.indexBuilds = 0;
}

/** In-progress refresh per colony. Heap-only; a global reset cold-starts. */
const refreshHeap = Object.create(null);

function resetRefreshHeap() {
    for (const key in refreshHeap) delete refreshHeap[key];
}

function assignedLookup(colonyName) {
    const set = Object.create(null);
    const targets = ROOM_REMOTE_TARGETS[colonyName] || [];
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].room) set[targets[i].room] = 1;
    }
    return set;
}

function refreshRemoteRoomTargets(room) {
    if (!periodicJobs.tickOpen()) return;
    if (!ROOM_REMOTE_TARGETS[room.name]) ROOM_REMOTE_TARGETS[room.name] = [];

    if (refreshBudgetExhausted()) return;
    let heap = refreshHeap[room.name];
    if (!heap) {
        heap = refreshHeap[room.name] = {sigs: Object.create(null), cold: true};
    }

    if (!heap.candidates) {
        refreshWorkStats.indexBuilds++;
        refreshWorkStats.queueWalks++;
        heap.assigned = assignedLookup(room.name);
        heap.queueIndex = indexColonyQueue(room.name);
        heap.candidates = remoteMining.getCandidateRemotesForProbe(room, {discoveryBatch: DISCOVERY_BATCH});
        heap.cursor = 0;
        heap.active = new Set();
        heap.started = Game.time;
    }

    const probeNew = remoteMining.shouldProbeNewRemotes(room);
    const candidates = heap.candidates;
    const assigned = heap.assigned;
    const queueIndex = heap.queueIndex;

    while (heap.cursor < candidates.length) {
        if (refreshBudgetExhausted()) {
            heap.cold = false;
            updateContestedAndBlocked(room);
            return;
        }
        refreshWorkStats.candidateLoops++;
        const rName = candidates[heap.cursor++];
        ensureSkIntel(rName);
        if (remoteMining.isRemoteClaimedByOther(room.name, rName)) continue;

        const hasAssignment = !!assigned[rName];
        const sig = remoteMining.remoteRefreshSignature(room.name, rName);
        if (hasAssignment && heap.sigs[rName] === sig) {
            refreshWorkStats.signatureSkips++;
            remoteMining.noteRemoteParent(rName, room.name);
            heap.active.add(rName);
            continue;
        }

        refreshWorkStats.fullEvals++;
        const hasLiveWork = remoteMining.hasLiveRemoteWork(room.name, rName)
            || countQueuedRoleFromIndex(queueIndex, 'remoteHarvester', rName)
            || countQueuedRoleFromIndex(queueIndex, 'reserver', rName);
        const hasSourceData = remoteMining.hasRemoteSourceDataForColony(room.name, rName);

        if (!hasAssignment && !hasLiveWork) {
            if (hasSourceData) {
                remoteMining.probeMiningRoute(room.name, rName, {allowLive: true});
            } else {
                if (!probeNew) continue;
                const rec = remoteMining.probeMiningRoute(room.name, rName, {allowLive: true});
                if (!rec || !rec.safe || rec.estimateScore > REMOTE_DISTANCE_MAX) continue;
            }
        } else {
            remoteMining.probeMiningRoute(room.name, rName, {allowLive: false});
        }

        remoteMining.trackRemoteRoom(rName, room);
        heap.active.add(rName);
        ingestColonyRemoteSources(room, rName);
        heap.sigs[rName] = remoteMining.remoteRefreshSignature(room.name, rName);
    }

    const skRooms = remoteMining.getColonySkRooms(room.name);
    for (let i = 0; i < skRooms.length; i++) attachSectorCenter(room, skRooms[i]);

    remoteMining.pruneRoomRemoteTargets(room.name, room);
    spawnState.remoteRoomTargets[room.name] = [...heap.active];
    spawnState.lastRemoteRefresh[room.name] = Game.time;
    heap.candidates = null;
    heap.cursor = 0;
    heap.active = null;
    heap.ready = true;
    updateContestedAndBlocked(room);
}

function contestCandidateRooms(room) {
    const exits = roomExitValues(room.name);
    const seen = Object.create(null);
    const out = [];
    const add = (name) => {
        if (!name || seen[name]) return;
        const owned = (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET)
            ? MY_ROOM_SET.has(name)
            : (MY_ROOMS && MY_ROOMS.includes(name));
        if (owned) return;
        seen[name] = 1;
        out.push(name);
    };
    for (let i = 0; i < exits.length; i++) add(exits[i]);
    const targets = ROOM_REMOTE_TARGETS[room.name] || [];
    for (let i = 0; i < targets.length; i++) {
        const remote = targets[i] && targets[i].room;
        if (!remote) continue;
        const hops = roomExitValues(remote);
        for (let j = 0; j < hops.length; j++) add(hops[j]);
    }
    return out;
}

function updateContestedAndBlocked(room) {
    const exitRooms = roomExitValues(room.name);
    const contestPool = contestCandidateRooms(room);

    const contestedRemote = contestPool.find(r => remoteMining.isContestedRemoteCandidate(room, r));
    if (contestedRemote) {
        if (spawnState.contestedRemotes[room.name] && spawnState.contestedRemotes[room.name] !== contestedRemote) {
            const prev = spawnState.contestedRemotes[room.name];
            if (INTEL[contestedRemote]) INTEL[contestedRemote].contestingCount = 0;
            if (INTEL[prev]) INTEL[prev].lastContest = Game.time;
        }
        spawnState.contestedRemotes[room.name] = contestedRemote;
    } else {
        spawnState.contestedRemotes[room.name] = undefined;
    }

    const blockedRemote = exitRooms.find(r => remoteMining.isBlockedRemoteCandidate(room, r));
    spawnState.blockedRemotes[room.name] = blockedRemote || undefined;
}

function handleContestedRoom(room) {
    const remoteName = spawnState.contestedRemotes[room.name];
    if (!remoteName || !remoteMining.isContestedRemoteCandidate(room, remoteName)) {
        spawnState.contestedRemotes[room.name] = undefined;
        return;
    }
    const intel = INTEL[remoteName];
    if (!intel) {
        spawnState.contestedRemotes[room.name] = undefined;
        return;
    }
    if ((intel.contestingCount || 0) > room.level * 2) {
        log.a(`${roomLink(room.name)} is no longer contesting ${roomLink(remoteName)} due to casualties.`, "LOCAL COMMAND:");
        intel.lastContest = Game.time;
        intel.contestingCount = 0;
        spawnState.noteContestRecycle(room.name, remoteName);
        return spawnState.contestedRemotes[room.name] = undefined;
    }
    // A recycle or abort already spent this remote. Do not queue another body
    // until the cooldown. Reservation still runs when the armed window is over.
    if (!spawnState.contestRequeueBlocked(room.name, remoteName)) {
        if (intel.armedHostile && intel.armedHostile + CREEP_LIFE_TIME > Game.time) {
            const flow = getFlowContext(room);
            const canQuad = usableEnergyState(room) >= 2 && flow.flowHealthy && flow.spareIncome >= 8;
            const waitFor = canQuad ? 4 : 2;
            // No targetRooms entry. The operation is what keeps the squad from
            // recycling at home. contestingCount moves when the body spawns.
            queueCreepIfNeeded({
                room, role: 'longbowSquad', priority: PRIORITIES.remoteHarvester + 1,
                numberNeeded: waitFor, destination: remoteName,
                operation: 'contestRemote',
                misc: {waitFor: waitFor}
            });
        } else {
            queueCreepIfNeeded({
                room, role: 'longbow', priority: PRIORITIES.remoteHarvester + 1,
                numberNeeded: 1, destination: remoteName
            });
        }
    }
    if (!intel.armedHostile || intel.armedHostile + CREEP_LIFE_TIME < Game.time) {
        handleReservation(room, remoteName);
    }
}

function handleBlockedRoom(room) {
    const exitRooms = roomExitValues(room.name);
    if (!exitRooms.length) {
        spawnState.blockedRemotes[room.name] = undefined;
        return;
    }

    let firstBlocked;
    for (const remoteName of exitRooms) {
        if (!remoteMining.isBlockedRemoteCandidate(room, remoteName)) continue;
        if (!firstBlocked) firstBlocked = remoteName;
        const intel = INTEL[remoteName];
        if (intel.armedHostile && intel.armedHostile + CREEP_LIFE_TIME > Game.time) continue;
        queueCreepIfNeeded({
            room, role: 'cleaner', priority: PRIORITIES.secondary,
            numberNeeded: 1, destination: remoteName
        });
    }
    spawnState.blockedRemotes[room.name] = firstBlocked;
}

// Drop the patrol target and the queued bodies. A funnel or not-ready room
// used to return before the clear, and misc kept spawning longbows.
function forgetBorderPatrol(room, dest) {
    if (!dest) return;
    clearOpQueueRole('longbow', dest, 'borderPatrol');
    clearOpQueueRole('longbowSquad', dest, 'borderPatrol');
    if (room.memory.borderPatrol === dest) room.memory.borderPatrol = undefined;
    if (room.memory.requestingBorderResponse === dest) room.memory.requestingBorderResponse = undefined;
}


function handleReservation(room, remoteName) {
    if (room.level < 4 || isSkRoom(remoteName) || remoteMining.isSectorCenterRoomName(remoteName)) return;
    // Harvest must be live before a reserver. A queued harvester is not
    // staffing: handleRemoteHarvesters can still skip and leave a CLAIM
    // body walking into an empty room. Cheapest check first.
    if (!getCreepCount(undefined, 'remoteHarvester', remoteName)) return;
    // A CLAIM body is 1250. A short bank cannot spawn it, and it should not
    // sit at the head of the queue ahead of a hauler.
    if (roomSpawnStarved(room)) return;
    // A long hostile or denied remote does not get another CLAIM body.
    // Zero income and a lost reservation still do: that is what brings income back.
    if (!remoteMining.remoteReserverKept(remoteName)) return;
    if (remoteMining.foreignReservationTicks(remoteName) > 0) return;

    // Reservation doubles source regen (1500 → 3000). Missing/low reserve beats
    // drones; a full room stays at normal reserver priority.
    const cap = remoteMining.controllerReserveSlots(remoteName);
    if (cap < 1) return;
    const ticks = remoteMining.reservationTicksLeft(remoteName);
    const reserved = INTEL[remoteName] && INTEL[remoteName].reservation === MY_USERNAME;
    // One reserver per destination by default. A second concurrent body is
    // only queued when one body cannot keep the reservation up (shared helper).
    const claimPerBody = room.level >= 7 ? 3 : 2;
    const numberNeeded = remoteMining.reserverBodiesWanted(remoteName, claimPerBody);
    const reserverPriority = (!reserved || ticks < 2000)
        ? PRIORITIES.reserver - 1
        : PRIORITIES.reserver;
    queueCreepIfNeeded({
        room,
        role: 'reserver',
        priority: reserverPriority,
        numberNeeded,
        destination: remoteName,
    });
}

function countQueuedRemoteBuilders(colonyName) {
    const queue = CREEP_QUEUES[colonyName];
    if (!queue) return 0;
    let n = 0;
    for (const key in queue) {
        const role = queue[key].role;
        if (role === 'remoteBuilder' || role === 'roadBuilder') n++;
    }
    return n;
}

function colonyRemoteBuilderTotal(colonyName) {
    return getCreepCount(undefined, 'remoteBuilder', undefined, undefined, colonyName)
        + getCreepCount(undefined, 'roadBuilder', undefined, undefined, colonyName)
        + countQueuedRemoteBuilders(colonyName);
}

function extraClaimHoldsRemoteBuilders(room) {
    try {
        if (!require('planUtils').isExtraClaimRoom()) return false;
    } catch (e) {
        if (!(typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length > 1)) return false;
    }
    if (room.storage) return false;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_STORAGE) return false;
    }
    return true;
}

/** Economy creeps do not spawn into a home breach. Defenders still queue elsewhere. */
function homeBreachedNow(room) {
    try {
        return !!require('module.defense').homeUnderBreach(room);
    } catch (e) {
        return false;
    }
}

function handleRemoteBuilder(room) {
    if (homeBreachedNow(room)) return;
    if (room.memory.remotePenalty || Game.cpu.bucket < BUCKET_MAX * 0.35) return;
    if (extraClaimHoldsRemoteBuilders(room)) return;
    const colony = room.name;
    const remoteTargets = ROOM_REMOTE_TARGETS[colony];
    if (!remoteTargets || !remoteTargets.length) return;
    // Dead remotes do not keep a road crew. The count is the rooms that
    // are still producing, or an active claim's single builder.
    const builderRooms = remoteMining.remoteBuilderRooms(colony);
    if (builderRooms.any && !builderRooms.alive) return;
    if (!getCreepCount(undefined, 'remoteHarvester', undefined, undefined, colony)) return;
    // A road crew walks into whatever remote needs roads. When every assigned
    // remote is an SK room with no guard on site, there is nowhere safe to
    // build, so no builder is queued (keepers kill them).
    let safeWork = false;
    for (let i = 0; i < remoteTargets.length && !safeWork; i++) {
        const target = remoteTargets[i];
        if (!target || !target.room) continue;
        const guard = remoteMining.skGuardRoom(colony, target.room);
        if (guard && isSkRoom(guard) && !hasSkAttackerCoverage(guard)) continue;
        safeWork = true;
    }
    if (!safeWork) {
        clearRoomRoleQueue(colony, 'remoteBuilder');
        clearRoomRoleQueue(colony, 'roadBuilder');
        return;
    }
    if (!colonyNeedsRoadWork(colony)) {
        // Parked or finished remotes leave no road work: drop queued builders too.
        clearRoomRoleQueue(colony, 'remoteBuilder');
        clearRoomRoleQueue(colony, 'roadBuilder');
        return;
    }
    let needed = remoteBuildersNeeded(colony);
    if (builderRooms.alive) needed = Math.min(needed, builderRooms.alive);
    // Throttle keeps one builder. Stopping the crew left haulers on full MOVE,
    // which costs more CPU than the builder that was cancelled.
    if ((room.memory.cpuOverage || 0) > 0 || Game.cpu.bucket < BUCKET_MAX * 0.5
        || remoteMining.cpuOverageThrottle(room)) {
        needed = Math.min(needed, 1);
    }
    if (!needed || colonyRemoteBuilderTotal(colony) >= needed) return;

    const priority = shouldDeprioritizeRemotes(room)
        ? PRIORITIES.remoteBuilder * 2
        : PRIORITIES.remoteBuilder;
    queueCreep(room, priority, {
        role: 'remoteBuilder',
        destination: colony
    });
}

function skVisibleHostiles(remoteName) {
    const vis = Game.rooms[remoteName];
    if (!vis || !vis.hostileCreeps) return null;
    const out = [];
    const hostiles = vis.hostileCreeps;
    for (let i = 0; i < hostiles.length; i++) {
        const c = hostiles[i];
        if (!c) continue;
            out.push({
                owner: c.owner && c.owner.username,
                attack: remoteMining.skBoostedParts(c, ATTACK),
                ranged: remoteMining.skBoostedParts(c, RANGED_ATTACK),
                heal: remoteMining.skBoostedParts(c, HEAL),
                hits: c.hits || 0,
                ticksToLive: c.ticksToLive || 0,
            });
    }
    const creeps = vis.creeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.owner || c.owner.username !== 'Source Keeper') continue;
            out.push({
                owner: 'Source Keeper',
                attack: remoteMining.skBoostedParts(c, ATTACK),
                ranged: remoteMining.skBoostedParts(c, RANGED_ATTACK),
                heal: remoteMining.skBoostedParts(c, HEAL),
                hits: c.hits || 0,
                ticksToLive: c.ticksToLive || 0,
            });
    }
    return out;
}

function skCivilianPaper(colonyName, remoteName) {
    const targets = ROOM_REMOTE_TARGETS[colonyName] || [];
    const out = [];
    for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t && t.room === remoteName && t.source) out.push(t);
    }
    return out;
}

/**
 * Guard only when the room is admitted and has source paper so miners and
 * haulers queue in the same pass. A parked or unknown-source room never
 * buys a 4410-energy SKAttacker on its own.
 */
function skShouldQueueGuard(room, remoteName) {
    if (!room || !remoteName || !isSkRoom(remoteName)) return false;
    // One chain for pickable + budget; the same function every other SK gate uses.
    if (remoteMining.skChainReason(room, remoteName) !== null) return false;
    if (!skCivilianPaper(room.name, remoteName).length) {
        remoteMining.noteSkGate(room.name, remoteName, 'noPaper');
        return false;
    }
    return true;
}

function handleSkCreeps(room, remoteName, opts) {
    const live = getCreepCount(undefined, 'SKAttacker', remoteName);
    // Missing attacker is the bottleneck for SK/center income: beat drones so
    // spawn energy can accumulate on the guard body instead of cheap remotes.
    // Replacement still beats drones so the lead window actually starts.
    const priority = live ? PRIORITIES.hauler : PRIORITIES.hauler - 0.5;
    queueCreepIfNeeded({
        room,
        role: 'SKAttacker',
        priority,
        numberNeeded: 1,
        destination: remoteName,
        colony: room.name,
    });
    // A kiting ranged wave is not this melee guard's fight. One ranged
    // follower spawns only when it out-damages their heal and lives their
    // shots. Otherwise the existing border-patrol pair takes the wave.
    const wave = skVisibleHostiles(remoteName);
    if (wave && remoteMining.skFollowerShouldSpawn(wave, room.energyCapacityAvailable || 0)) {
        queueCreepIfNeeded({
            room,
            role: 'invaderKillerSk',
            priority: PRIORITIES.hauler,
            numberNeeded: 1,
            destination: remoteName,
            colony: room.name,
        });
    } else if (wave && remoteMining.skInvadersNeedPatrol(wave)) {
        remoteMining.logSkWave(remoteName, 'patrol');
        if (!room.memory.borderPatrol) room.memory.borderPatrol = remoteName;
    }
    if (opts && opts.guardOnly) return;
    if (!hasSkAttackerCoverage(remoteName)) return;
    queueCreepIfNeeded({
        room, role: 'commodityMiner', priority: PRIORITIES.roadBuilder,
        numberNeeded: 1, destination: remoteName,
        other: {localMineral: true, skRoom: remoteName}
    });
    handleSectorCenterMineral(room, remoteName);
    attachSectorCenter(room, remoteName);
}

/**
 * One staffing pass: guard first, then a harvester per source. Haulers
 * wait for handleRemoteHaulers once a harvester covers the source.
 * Miners wait at home (skGuardBlocksWork) until the guard is on site, so
 * they enter with it rather than dying in the hallway.
 */
function staffSkRoom(room, remoteName) {
    if (!skShouldQueueGuard(room, remoteName)) return false;
    try { require('remoteBudget').beginStaffing(remoteName, Game.time); } catch (e) { /* optional */
    }
    handleSkCreeps(room, remoteName);
    const sources = skCivilianPaper(room.name, remoteName);
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (!s || !s.source) continue;
        queueCreepIfNeeded({
            room, role: 'remoteHarvester',
            priority: PRIORITIES.remoteHarvester,
            numberNeeded: 1, destination: remoteName,
            assignment: s.source,
            other: {source: s.source, score: s.score, skRoom: remoteName},
        });
    }
    return true;
}

/** Budget-pass reconciliation: queue only the guard for an admitted SK room. */
function queueSkGuard(remoteName, colonyName) {
    const room = Game.rooms[colonyName];
    if (!room || !remoteName) return false;
    if (!skShouldQueueGuard(room, remoteName)) return false;
    handleSkCreeps(room, remoteName, {guardOnly: true});
    return true;
}

function attachSectorCenter(room, skRoomName) {
    const center = remoteMining.getAdjacentSectorCenter(skRoomName);
    if (!center) return;
    if (remoteMining.isRemoteClaimedByOther(room.name, center)) return;
    const intel = INTEL[center];
    if (intel) {
        if (intel.owner || intel.obstacles) return;
        if (intel.threatLevel > 1 || intel.roomHeat > 250) return;
    }
    remoteMining.trackRemoteRoom(center, room);
    const rec = remoteMining.probeMiningRoute(room.name, center, {allowLive: false});
    if (!hasSkAttackerCoverage(skRoomName)) return;
    if (rec && rec.safe && !colonyAlreadyIngestedRemote(room.name, center)) {
        ingestColonyRemoteSources(room, center);
    }
}

function handleSectorCenterMineral(room, skRoomName) {
    const center = remoteMining.getAdjacentSectorCenter(skRoomName);
    if (!center) return;
    const intel = INTEL[center];
    if (intel) {
        if (intel.owner) return;
        if (intel.threatLevel > 1) return;
        if (intel.cached && !intel.mineral) return;
        if (intel.mineralAmount === 0) {
            const regen = typeof MINERAL_REGEN_TIME !== 'undefined' ? MINERAL_REGEN_TIME : 50000;
            if (intel.cached && intel.cached + regen > Game.time) return;
        }
    }
    queueCreepIfNeeded({
        room,
        role: 'commodityMiner',
        priority: PRIORITIES.roadBuilder,
        numberNeeded: 1,
        destination: center,
        other: {localMineral: true, skRoom: skRoomName}
    });
}

function remoteHarvesterRank(room, sourceEntry) {
    const adjacent = remoteMining.isExitNeighbor(room.name, sourceEntry.room) ? 0 : 1;
    const keeper = remoteMining.isKeeperYieldRoom(sourceEntry.room) ? 0 : 1;
    return adjacent * 100000 + keeper * 10000 + remoteMining.sourcePickScore(sourceEntry);
}

let rankedSourcesTick = -1;
const rankedSourcesCache = {};

function rankRemoteSources(room) {
    if (rankedSourcesTick !== Game.time) {
        rankedSourcesTick = Game.time;
        for (const key in rankedSourcesCache) delete rankedSourcesCache[key];
    }
    if (rankedSourcesCache[room.name]) return rankedSourcesCache[room.name];
    const remoteSource = ROOM_REMOTE_TARGETS[room.name] || [];
    const ranked = [];
    for (let i = 0; i < remoteSource.length; i++) {
        const s = remoteSource[i];
        const adjacent = remoteMining.isExitNeighbor(room.name, s.room);
        if (shouldSkipRemote(room, s.room)) continue;
        if (!adjacent && remoteMining.isRemoteClaimedByOther(room.name, s.room, s.source)) continue;
        if (!adjacent && !remoteMining.isRemoteSourceWorthMining(room, s, {assigned: true})) continue;
        const guard = remoteMining.skGuardRoom(room.name, s.room);
        if (guard && !hasSkAttackerCoverage(guard)) continue;
        if (!adjacent && !passesNoRoadSpawnGate(room, s)) continue;
        ranked.push(s);
    }
    ranked.sort((a, b) => remoteHarvesterRank(room, a) - remoteHarvesterRank(room, b));
    rankedSourcesCache[room.name] = ranked;
    return ranked;
}

function keptRemoteSourceIds(room, ranked) {
    const maxH = spawnRemoteHarvesterCap(room, ranked);
    const keep = new Set();
    for (let i = 0; i < ranked.length && keep.size < maxH; i++) {
        if (ranked[i].source) keep.add(ranked[i].source);
    }
    return keep;
}

function handleRemoteHarvesters(room) {
    if (homeBreachedNow(room)) return;
    scanColonyRemoteCreeps();
    const remoteSource = ROOM_REMOTE_TARGETS[room.name];
    if (!remoteSource || !remoteSource.length) return;
    const homeSources = (room.sources && room.sources.length) || 0;
    if (homeSources && getCreepCount(room, 'stationaryHarvester') < homeSources) return;

    const ranked = rankRemoteSources(room);
    const maxH = spawnRemoteHarvesterCap(room, ranked);
    const assigned = new Set(ranked.filter(s => s && s.source).map(s => s.source));
    const live = countCappedRemoteHarvesters(room.name, assigned);
    const queued = countQueuedHarvestersForAssigned(room.name, assigned);
    const slots = live + queued;
    // Over the cap, do not replace. Orphans / SK-home waiters do not fill this.
    if (slots > maxH) return;

    const needsSpawn = [];
    for (let i = 0; i < ranked.length; i++) {
        const s = ranked[i];
        if (sourceNeedsHarvester(room.name, s.source, s.room)) needsSpawn.push(s);
    }
    if (!needsSpawn.length) return;

    const keep = keptRemoteSourceIds(room, ranked);

    // At the cap, only replace a source that still belongs in the kept set.
    // An empty neighbor does not sneak in beside a full roster.
    const atCap = slots === maxH;
    let pick = null;
    let bestRank = Infinity;
    for (let i = 0; i < needsSpawn.length; i++) {
        const s = needsSpawn[i];
        if (!s.source || !keep.has(s.source)) continue;
        if (atCap && getCreepCount(undefined, 'remoteHarvester', s.room, undefined, undefined, s.source) !== 1) continue;
        const rank = remoteHarvesterRank(room, s);
        if (rank < bestRank) {
            bestRank = rank;
            pick = s;
        }
    }

    if (pick && pick.room) {
        const priority = remoteMining.isExitNeighbor(room.name, pick.room)
            ? PRIORITIES.adjacentRemoteHarvester
            : PRIORITIES.remoteHarvester;
        const skRoom = remoteMining.skGuardRoom(room.name, pick.room);
        const partner = doubleHarvestPartner(room, pick);
        queueCreepIfNeeded({
            room, role: 'remoteHarvester', priority,
            numberNeeded: 1, destination: pick.room,
            assignment: pick.source,
            other: {
                source: pick.source,
                score: pick.score,
                skRoom: skRoom || undefined,
                pair: partner ? partner.source : undefined,
                double: partner ? 1 : undefined,
            }
        });
    }
}

function doubleHarvestPartner(room, sourceEntry) {
    if (!room || !sourceEntry || !sourceEntry.source || !sourceEntry.room) return null;
    if (remoteMining.isKeeperYieldRoom(sourceEntry.room)) return null;
    const targets = ROOM_REMOTE_TARGETS[room.name] || [];
    let mate = null;
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!s || s.room !== sourceEntry.room || s.source === sourceEntry.source) continue;
        if (mate) return null;
        mate = s;
    }
    if (!mate || !mate.source) return null;
    if (!remoteSourcePadBuilt(sourceEntry.source) || !remoteSourcePadBuilt(mate.source)) return null;
    const a = Game.getObjectById(sourceEntry.source);
    const b = Game.getObjectById(mate.source);
    if (!a || !b || !a.pos || !b.pos || a.pos.roomName !== b.pos.roomName) return null;
    const gap = Math.max(Math.abs(a.pos.x - b.pos.x), Math.abs(a.pos.y - b.pos.y));
    if (!(gap > 0)) return null;
    let yieldPerCpu = 0;
    try { yieldPerCpu = require('remoteBudget').yieldPerCpu() || 0; } catch (e) { yieldPerCpu = 0; }
    if (!(yieldPerCpu > 0)) return null;
    const intel = INTEL[sourceEntry.room];
    const keeper = remoteMining.isKeeperYieldRoom(sourceEntry.room);
    const energy = keeper ? SOURCE_ENERGY_KEEPER_CAPACITY
        : (intel && intel.reservation === MY_USERNAME)
            ? SOURCE_ENERGY_CAPACITY : SOURCE_ENERGY_NEUTRAL_CAPACITY;
    const roads = routeHasBuiltRoads(room.name, sourceEntry.room);
    const moveRatio = roads ? 0.5 : 1;
    const pad = (typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000;
    const harvestCpu = require('harvestCpu');
    const cap = harvestCpu.bufferWorkCap(energy, pad, HARVEST_POWER, ENERGY_REGEN_TIME);
    const nonMove = maxBodyNonMoveParts(roads);
    if (!harvestCpu.doubleHarvestPays({
        yieldPerCpu: yieldPerCpu,
        sourceEnergy: energy,
        gap: gap,
        moveRatio: moveRatio,
        maxWork: cap > 0 ? Math.min(nonMove - 1, cap) : nonMove - 1,
        harvestPower: HARVEST_POWER,
        regenTime: ENERGY_REGEN_TIME,
        life: CREEP_LIFE_TIME,
    })) return null;
    return mate;
}

let colonyRemoteCreepScanTick = -1;
const colonyRemoteCreepScan = {};

function scanColonyRemoteCreeps() {
    if (colonyRemoteCreepScanTick === Game.time) return;
    colonyRemoteCreepScanTick = Game.time;
    const scan = getColonyRemoteCreepScan();
    for (const key in colonyRemoteCreepScan) delete colonyRemoteCreepScan[key];
    for (const colony in scan) colonyRemoteCreepScan[colony] = scan[colony];
    for (const colony in CREEP_QUEUES) {
        if (!colonyRemoteCreepScan[colony]) {
            colonyRemoteCreepScan[colony] = {
                harvesters: [], haulersBySource: {}, occupiedSources: new Set(), liveRemoteRooms: new Set(),
            };
        }
        addQueuedHarvesterSources(colony);
    }
}

function addQueuedHarvesterSources(colony) {
    const bucket = colonyRemoteCreepScan[colony];
    if (!bucket) return;
    const queue = CREEP_QUEUES[colony];
    if (!queue) return;
    for (const key in queue) {
        const entry = queue[key];
        if (entry.role === 'remoteHarvester') {
            if (entry.assignment) bucket.occupiedSources.add(entry.assignment);
            else if (entry.other && entry.other.source) bucket.occupiedSources.add(entry.other.source);
            if (entry.destination) bucket.liveRemoteRooms.add(entry.destination);
        } else if (entry.role === 'remoteHauler' && entry.other && entry.other.remoteRoom) {
            bucket.liveRemoteRooms.add(entry.other.remoteRoom);
        }
    }
}

function handleRemoteHaulers(room) {
    if (homeBreachedNow(room)) return;
    scanColonyRemoteCreeps();
    const scan = colonyRemoteCreepScan[room.name];
    if (!scan || !scan.harvesters.length) return;

    const ranked = rankRemoteSources(room);
    const keep = keptRemoteSourceIds(room, ranked);
    const targets = ROOM_REMOTE_TARGETS[room.name] || [];
    const srcById = new Map();
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].source) srcById.set(targets[i].source, targets[i]);
    }
    const rankBySource = new Map();
    const keeperSourcesByDest = Object.create(null);
    let allowed = 0;
    const seenKeep = new Set();
    for (let i = 0; i < scan.harvesters.length; i++) {
        const harvester = scan.harvesters[i];
        // A miner still walking out of the colony does not justify a fleet.
        if (!remoteMining.harvesterCoversSource(harvester)) continue;
        const other = harvester.memory.other || {};
        const dest = harvester.memory.destination;
        if (!other.source || !dest) continue;
        const ids = [other.source];
        if (other.pair && keep.has(other.pair)) ids.push(other.pair);
        for (let k = 0; k < ids.length; k++) {
            const sourceId = ids[k];
            if (!keep.has(sourceId) || seenKeep.has(sourceId)) continue;
            seenKeep.add(sourceId);
            const destIntel = INTEL[dest];
            const keeperYield = remoteMining.isKeeperYieldRoom(dest) || !!(destIntel && destIntel.sk);
            if (keeperYield) {
                if (!keeperSourcesByDest[dest]) keeperSourcesByDest[dest] = [];
                keeperSourcesByDest[dest].push(sourceId);
            }
            allowed += maxHaulersForSource(room, dest, keeperYield, sourceId);
            const listed = srcById.get(sourceId);
            rankBySource.set(sourceId, remoteHarvesterRank(room, {
                room: dest,
                score: (listed && listed.score) || other.score || 0,
            }));
        }
    }
    const live = getCreepCount(undefined, 'remoteHauler', undefined, undefined, room.name);
    const queued = countQueuedHaulers(room.name);
    let slots = live + queued;

    const harvesters = scan.harvesters.slice().sort((a, b) => {
        const aId = a.memory.other && a.memory.other.source;
        const bId = b.memory.other && b.memory.other.source;
        return (rankBySource.get(aId) || Infinity) - (rankBySource.get(bId) || Infinity);
    });
    const seen = new Set();
    for (const harvester of harvesters) {
        if (!remoteMining.harvesterCoversSource(harvester)) continue;
        if (shouldSkipRemote(room, harvester.memory.destination)) continue;
        const dest = harvester.memory.destination;
        // Dead remotes skip the per-source haul math. The cap below still
        // trims a claim that is allowed a single hauler.
        if (!(remoteMining.remoteHaulerCap(dest, 1) > 0)) continue;
        const guard = remoteMining.skGuardRoom(room.name, dest)
            || (harvester.memory.other && harvester.memory.other.skRoom);
        if (guard && !hasSkAttackerCoverage(guard)) continue;
        const primary = harvester.memory.other && harvester.memory.other.source;
        const ids = [];
        if (primary) ids.push(primary);
        const pair = harvester.memory.other && harvester.memory.other.pair;
        if (pair && pair !== primary && keep.has(pair)) ids.push(pair);
        for (let s = 0; s < ids.length; s++) {
        const sourceId = ids[s];
        if (!sourceId || seen.has(sourceId)) continue;
        seen.add(sourceId);
        const destIntel = INTEL[dest];
        const keeperYield = remoteMining.isKeeperYieldRoom(dest) || !!(destIntel && destIntel.sk);
        const poolIds = keeperYield ? (keeperSourcesByDest[dest] || [sourceId]) : null;
        const haulIds = poolIds || [sourceId];
        let expiring = 0;
        const assignedHaulers = [];
        for (let h = 0; h < haulIds.length; h++) {
            const list = scan.haulersBySource[haulIds[h]] || [];
            for (let i = 0; i < list.length; i++) {
                if (haulerExpiringSoon(list[i], dest)) expiring++;
                else assignedHaulers.push(list[i]);
            }
        }
        const onRoads = routeHasBuiltRoads(room.name, dest);
        const srcObjEarly = Game.getObjectById(sourceId);
        if (srcObjEarly && srcObjEarly.pos) {
            remoteMining.noteHaulPath(room.name, sourceId, srcObjEarly.pos, onRoads);
        }
        let targetCapacity = 0;
        let rate = 0;
        let walk = 0;
        if (poolIds) {
            const pooled = remoteMining.pooledHaulFromHarvesters(scan.harvesters, dest);
            rate = remoteMining.poolHarvestRate(dest, pooled.rate) || pooled.rate;
            walk = pooled.walk;
            targetCapacity = pooled.need > 0 ? pooled.need : remoteMining.roomHaulingRequired(room, dest);
            for (let h = 0; h < poolIds.length; h++) {
                const hid = poolIds[h];
                const srcInfo = srcById.get(hid);
                const measured = remoteMining.cachedHaulTicks(room.name, hid, onRoads);
                const one = measured > 0 ? measured : remoteMining.haulWalkTicks(
                    room.name, dest, (srcInfo && srcInfo.score) || 0, {sourceId: hid, onRoads: onRoads});
                if (one > walk) walk = one;
            }
            if (!(rate > 0)) {
                rate = targetCapacity > 0 && walk > 0
                    ? targetCapacity / remoteMining.haulRoundTrip(walk) / remoteMining.HAUL_POOL_MARGIN
                    : 0;
            }
        } else {
            targetCapacity = sourceId === primary ? harvester.memory.other.haulingRequired : 0;
            if (!targetCapacity) {
                const srcInfo = srcById.get(sourceId);
                const power = harvester.getActiveBodyparts
                    ? harvester.getActiveBodyparts(WORK) * HARVEST_POWER : 0;
                targetCapacity = remoteMining.estimateHaulingRequired(
                    room.name, dest, (srcInfo && srcInfo.score) || (harvester.memory.other.score) || 0, power, {
                        sourceId: sourceId,
                        onRoads: onRoads,
                    });
            }
        }
        const starved = roomSpawnStarved(room);
        const spawnEnergy = starved
            ? starveSpawnBudget(room)
            : (roomInSpawnRecovery(room) ? recoverySpawnEnergy(room) : room.energyCapacityAvailable);
        const maxCarryPerHauler = remoteMining.maxHaulerCarryParts(room.level, onRoads, spawnEnergy);
        const maxHaulers = keep.has(sourceId)
            ? (poolIds
                ? poolIds.reduce((n, id) => n + maxHaulersForSource(room, dest, true, id), 0)
                : maxHaulersForSource(room, dest, keeperYield, sourceId))
            : 1;
        // Zero income, a lost reservation, or a long hostile/denied spell
        // stops the replacement. Existing bodies finish their lives.
        const haulLimit = remoteMining.remoteHaulerCap(dest, maxHaulers);
        if (!(haulLimit > 0)) continue;
        if (!poolIds && assignedHaulers.length >= haulLimit) continue;
        const padBuilt = remoteSourcePadBuilt(sourceId);
        const minCarryPerHauler = remoteHaulerMinCarry(room.level, onRoads, padBuilt);
        const haulOther = harvester.memory.other || {};
        const srcInfo = srcById.get(sourceId);
        const measuredWalk = remoteMining.cachedHaulTicks(room.name, sourceId, onRoads);
        if (!poolIds) {
            walk = measuredWalk > 0 ? measuredWalk : ((sourceId === primary && haulOther.haulingWalk) || remoteMining.haulWalkTicks(
                room.name, dest, (srcInfo && srcInfo.score) || haulOther.score || 0, {sourceId: sourceId, onRoads: onRoads}));
            rate = haulOther.harvestRate;
            if (measuredWalk > 0 && rate > 0) {
                targetCapacity = remoteMining.carryEnergyForRate(rate, measuredWalk, {
                    onRoads: onRoads,
                    keeper: keeperYield,
                });
            } else if (!(rate > 0) && walk > 0 && targetCapacity > 0 && !(measuredWalk > 0)) {
                const buffer = onRoads ? 1.25 : 1.4;
                rate = targetCapacity / (walk * 2 * buffer);
            }
        }
        const planIds = poolIds || sourceId;
        let plan = queuedHaulPlan(room.name, planIds, padBuilt, maxCarryPerHauler, minCarryPerHauler);
        if (poolIds) {
            const thisCount = (scan.haulersBySource[sourceId] || []).length
                + queuedHaulPlan(room.name, sourceId, padBuilt, maxCarryPerHauler, minCarryPerHauler).n;
            let minCount = thisCount;
            for (let h = 0; h < poolIds.length; h++) {
                const id = poolIds[h];
                const n = (scan.haulersBySource[id] || []).length
                    + queuedHaulPlan(room.name, id, padBuilt, maxCarryPerHauler, minCarryPerHauler).n;
                if (n < minCount) minCount = n;
            }
            if (thisCount > minCount) continue;
        }
        const srcObj = Game.getObjectById(sourceId);
        const pickupPos = srcObj && srcObj.pos;
        const urgent = !!(srcObj && remoteMining.sourceHaulUrgent(srcObj, 1000));
        const priority = PRIORITIES.remoteHauler;
        const haulOpts = {
            assignedHaulers, expiring, targetCapacity,
            maxCarryPerHauler, maxHaulers: haulLimit, padBuilt,
            rate, walk, onRoads, level: room.level,
            slots, allowed, urgent, starved,
            dest, sourceId, pooled: !!poolIds,
        };
        while (targetCapacity && sourceNeedsHaulerSpawn(Object.assign(haulOpts, {
            queuedHaulers: plan.n, queuedCarry: plan.carry, slots,
        }))) {
            const haulSlot = assignedHaulers.length + plan.n;
            const tally = sourceHaulTally(Object.assign(haulOpts, {
                queuedHaulers: plan.n, queuedCarry: plan.carry, slots,
            }));
            // Pooled keeper: size off live carry, full bodies up to the room
            // target. A 0 from nextHaulerCarryParts used to fall through to
            // the no-container 4-CARRY scoop.
            let parts;
            if (poolIds) {
                parts = remoteMining.pooledHaulerCarryParts(
                    tally.have, targetCapacity, maxCarryPerHauler);
                if (!(parts > 0)) break;
            } else {
                const haveForSize = tally.properN > 0 ? tally.have : 0;
                parts = remoteMining.nextHaulerCarryParts(
                    haveForSize, targetCapacity, maxCarryPerHauler, onRoads, room.level, rate, walk);
            }
            const minParts = parts > 0 ? parts : minCarryPerHauler;
            const cap = poolIds ? targetCapacity : haulCarryCap(targetCapacity);
            const spawnParts = fitHaulBody(tally.have, targetCapacity, cap, minParts);
            if (!spawnParts) {
                logHaulCap(dest, sourceId, tally.have, targetCapacity, cap, minParts);
                break;
            }
            if (spawnParts < minParts) logHaulCap(dest, sourceId, tally.have, targetCapacity, cap, spawnParts);
            const added = queueCreep(room, priority + haulSlot, {
                role: 'remoteHauler',
                destination: room.name,
                other: {
                    source: sourceId,
                    remoteRoom: dest,
                    harvestAmount: Math.max(CARRY_CAPACITY, spawnParts * CARRY_CAPACITY),
                    harvestRate: harvester.memory.other.harvestRate,
                    skRoom: guard || undefined,
                    pickupX: pickupPos && pickupPos.x,
                    pickupY: pickupPos && pickupPos.y,
                    haulSlot,
                }
            });
            if (!added) break;
            slots++;
            plan = queuedHaulPlan(room.name, planIds, padBuilt, maxCarryPerHauler, minCarryPerHauler);
            if (poolIds) break;
        }
        }
    }
}

function processRemoteSpecificTasks(room, remoteName) {
    if (!remoteName || !INTEL[remoteName]) return;
    remoteMining.trackRemoteRoom(remoteName, room);
    remoteMining.noteRemoteRoom(remoteName);
    if (!isSkRoom(remoteName)) handleReservation(room, remoteName);
    if (INTEL[remoteName].invaderCore > Game.time) handleInvaderCore(room, remoteName);
}

let skipRemoteTick = -1;
let skipRemoteCache = Object.create(null);

function shouldSkipRemote(room, remoteName) {
    if (skipRemoteTick !== Game.time) {
        skipRemoteTick = Game.time;
        skipRemoteCache = Object.create(null);
    }
    const key = room.name + '|' + remoteName;
    if (key in skipRemoteCache) return skipRemoteCache[key];
    return skipRemoteCache[key] = shouldSkipRemoteUncached(room, remoteName);
}

function shouldSkipRemoteUncached(room, remoteName) {
    const avoid = Memory.avoidRemotes;
    if (avoid && avoid.length) {
        for (let i = 0; i < avoid.length; i++) {
            if (avoid[i] === remoteName) return true;
        }
    }
    const cpuDrop = Memory._cpuDrop && Memory._cpuDrop[remoteName];
    if (cpuDrop && (cpuDrop.until || cpuDrop) > Game.time) return true;
    try {
        if (require('remoteBudget').netHeld(remoteName)) return true;
    } catch (e) { /* budget module optional */
    }
    if (!INTEL[remoteName]) return true;
    // Neighbor stronghold or an Invader-owned controller. Spawn stays off;
    // the paper claim is kept for a stronghold and dropped for an owner.
    if (remoteMining.remoteEconomySuspended(remoteName)) return true;
    if (remoteMining.allyHoldsRemote(remoteName)) return true;
    if (remoteMining.foreignReservationTicks(remoteName) > 0) return true;
    if (isSkRoom(remoteName) && !skMiningAllowed(room)) return true;
    if (isSkRoom(remoteName) && !remoteMining.isAllowedSkRoom(room.name, remoteName)) return true;
    if (isSkRoom(remoteName)) return skTowersOrCombatBlock(remoteName);
    if (remoteMining.isSectorCenterRoomName(remoteName)) {
        if (!skMiningAllowed(room) || !remoteMining.isSectorCenterAddOn(room.name, remoteName)) return true;
        if (INTEL[remoteName].owner || INTEL[remoteName].obstacles) return true;
        if (!INTEL[remoteName].sources) return true;
        if (remoteMining.remoteCombatBlocksMining(remoteName)) return true;
        return skTowersOrCombatBlock(remoteMining.getSectorCenterSkParent(room.name, remoteName) || remoteName);
    }
    if (INTEL[remoteName].owner && INTEL[remoteName].owner !== MY_USERNAME) return true;
    if (!INTEL[remoteName].sources) return true;
    if (remoteMining.obstaclesBlockMining(INTEL[remoteName], room.name, remoteName)) return true;
    return remoteMining.remoteCombatBlocksMining(remoteName);
}




function remoteCreepQueue(room) {
    if (typeof REMOTE_MINING !== 'undefined' && !REMOTE_MINING) return;
    // Bootstrap rooms hold no paper remotes. E43S9 claimed three neighbors
    // at RCL1 with no spawn. Unstaffed ones drop so a staffed neighbor can
    // take them; a remote with live workers stays for the haul path below.
    const bootstrap = require('bodyHelpers').roomBootstrapping(room);
    if (bootstrap) {
        const held = ROOM_REMOTE_TARGETS[room.name];
        const names = [];
        for (let i = 0; held && i < held.length; i++) {
            const r = held[i] && held[i].room;
            if (r && names.indexOf(r) === -1 && !remoteMining.hasLiveRemoteStaff(room.name, r)) names.push(r);
        }
        for (let i = 0; i < names.length; i++) remoteMining.dropRemoteFromColony(room.name, names[i], 'bootstrap');
        if (!(ROOM_REMOTE_TARGETS[room.name] || []).length) {
            forgetBorderPatrol(room, room.memory.borderPatrol);
            return;
        }
    }
    // Named energy recovery must not clear the remote fleet before the
    // spawn-collapse path. That wipe removed the income the room needed
    // to leave recovery. A room that can still pay keeps staffing. A real
    // collapse only hauls miners already on a pad (E57s11 pads sat full
    // when this whole queue was skipped).
    let energyRecovery = false;
    try {
        energyRecovery = !!require('module.energyGovernor').roomInEnergyRecovery(room);
    } catch (e) { /* governor optional */
    }
    if (remoteRecoveryPlan(roomRemoteRecoveryView(room, energyRecovery)) === 'haul') {
        if (!spawnState.throttleReady(spawnState.remoteTick, room.name, spawnState.REMOTE_INTERVAL)) return;
        if (lowPower.isOn(room)) {
            clearRoomRoleQueue(room.name, 'remoteHauler');
            return;
        }
        handleRemoteHaulers(room);
        return;
    }
    if (!spawnState.throttleReady(spawnState.remoteTick, room.name, spawnState.REMOTE_INTERVAL)) return;
    purgeRemoteIntelScouts(room);
    // Do not claim neighbors as remotes while the empire is funneling this
    // room — that would steal staffed remotes from RCL8 parents. Prune so
    // leftover paper claims drop and parents can take the exits.
    if (isFunnelRoom(room) && empireHasRcl8Terminal()) {
        forgetBorderPatrol(room, room.memory.borderPatrol);
        remoteMining.pruneRoomRemoteTargets(room.name, room);
        return;
    }
    const tAs = Game.cpu.getUsed();
    if (!bootstrap) assignNeighborRemotes(room);
    if (typeof noteHot === 'function') noteHot('rq.as', room.name, Game.cpu.getUsed() - tAs);
    // Local 5W harvesters still beat remotes on priority. Energy state never
    // blocks queueing a next-door harvester.
    if (!roomReadyForRemotes(room)) {
        forgetBorderPatrol(room, room.memory.borderPatrol);
        return;
    }
    const prevPatrol = room.memory.borderPatrol;
    room.memory.borderPatrol = undefined;

    const homeIntel = INTEL[room.name];
    if (room.memory.dangerousAttack || (homeIntel && homeIntel.threatLevel > 2)) {
        forgetBorderPatrol(room, prevPatrol);
        spawnState.remoteRoomTargets[room.name] = undefined;
        spawnState.lastRemoteRefresh[room.name] = 0;
        return;
    }

    const since = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
    const forceRefresh = !!(homeIntel && homeIntel.refreshRemotes);
    const refreshDue = !spawnState.lastRemoteRefresh[room.name]
        || spawnState.lastRemoteRefresh[room.name] + CREEP_LIFE_TIME < Game.time;
    let didRefresh = false;
    const refreshInFlight = !!(refreshHeap[room.name] && refreshHeap[room.name].candidates);
    if (since > 1 && (forceRefresh || refreshInFlight
        || (refreshDue && remoteMining.refreshStaggerDue(room.name, forceRefresh)))) {
        if (periodicJobs.tickOpen()) {
            const tRf = Game.cpu.getUsed();
            refreshRemoteRoomTargets(room);
            didRefresh = true;
            if (typeof noteHot === 'function') noteHot('rq.rf', room.name, Game.cpu.getUsed() - tRf);
            if (homeIntel && !(refreshHeap[room.name] && refreshHeap[room.name].candidates)) {
                homeIntel.refreshRemotes = undefined;
            }
        }
    }

    const tWork = Game.cpu.getUsed();
    let t = tWork;
    ingestAdjacentSkRooms(room);
    noteSpent('rq.sk', room, t);

    const tAct = Game.cpu.getUsed();
    t = tAct;
    scanColonyRemoteCreeps();
    noteSpent('rq.sc', room, t);

    t = Game.cpu.getUsed();
    const scan = colonyRemoteCreepScan[room.name];
    const activeRemotes = remoteMining.getActiveRemoteRooms(room, shouldSkipRemote, {
        cachedRemotes: spawnState.remoteRoomTargets[room.name],
        liveRemoteRooms: scan && scan.liveRemoteRooms,
    });
    spawnState.remoteRoomTargets[room.name] = activeRemotes;
    noteSpent('rq.ar', room, t);

    t = Game.cpu.getUsed();
    // Combat-blocked remotes are dropped from activeRemotes, so patrol must be
    // picked from the assignment list (and live workers) instead.
    const threat = findAssignedRemoteThreat(room, scan && scan.liveRemoteRooms);
    if (threat) handleThreatLevel(room, threat);
    if (prevPatrol && prevPatrol !== room.memory.borderPatrol) forgetBorderPatrol(room, prevPatrol);
    noteSpent('rq.th', room, t);
    noteSpent('rq.act', room, tAct);

    t = Game.cpu.getUsed();
    for (let i = 0; i < activeRemotes.length; i++) {
        processRemoteSpecificTasks(room, activeRemotes[i]);
    }
    queueLevelZeroCoreClears(room, activeRemotes);
    noteSpent('rq.proc', room, t);

    // SK guard follows admission. Paper the room first so miners queue in
    // the same staffing pass as the attacker. Haulers wait until a miner
    // covers. A parked or unknown-source room never gets a guard on its own.
    t = Game.cpu.getUsed();
    if (skMiningAllowed(room)) {
        const guarded = new Set();
        const queueGuard = (name) => {
            if (!name || guarded.has(name) || !isSkRoom(name)) return;
            if (!remoteMining.isAllowedSkRoom(room.name, name)) return;
            guarded.add(name);
            // Cores/towers stay blocked for a TTL — do not spawn the guard.
            // Invader waves: still queue the attacker so it is ready when dest clears.
            if (remoteMining.remotePersistentBlock(name)) return;
            if (skTowersOrCombatBlock(name)) return;
            if (!remoteMining.getMiningRouteRecord(name, room.name)) {
                remoteMining.probeMiningRoute(room.name, name, {allowLive: false});
            }
            if (!colonyAlreadyIngestedRemote(room.name, name)) {
                ingestColonyRemoteSources(room, name);
            }
            staffSkRoom(room, name);
        };
        const assignedSk = remoteMining.getColonySkGuardRooms(room.name);
        for (let i = 0; i < assignedSk.length; i++) queueGuard(assignedSk[i]);
        for (let i = 0; i < activeRemotes.length; i++) queueGuard(activeRemotes[i]);
        try {
            const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
            const ranked = saved && saved.colonies && saved.colonies[room.name]
                ? saved.colonies[room.name].rooms : (saved && saved.rooms);
            if (ranked) for (let i = 0; i < ranked.length; i++) queueGuard(ranked[i]);
        } catch (e) { /* budget optional */
        }
    }
    noteSpent('rq.gd', room, t);

    t = Game.cpu.getUsed();
    handleBlockedRoom(room);
    noteSpent('rq.blk', room, t);
    noteSpent('rq.work', room, tWork);

    if (room.memory.noRemote) return;

    // Refresh already pruned at the end of that pass.
    const tStaff = Game.cpu.getUsed();
    t = tStaff;
    if (didRefresh) {
        spawnState.lastRemotePrune[room.name] = Game.time;
    } else {
        const lastPrune = spawnState.lastRemotePrune[room.name] || 0;
        if (lastPrune + 50 <= Game.time) {
            remoteMining.pruneRoomRemoteTargets(room.name, room);
            spawnState.lastRemotePrune[room.name] = Game.time;
        }
    }
    purgeUnguardedSkQueue(room);
    noteSpent('rq.pr', room, t);

    t = Game.cpu.getUsed();
    // A full room does not replace the fleet that would walk energy into it.
    // Reservers, builders, and source-keeper guards above this line still queue.
    if (lowPower.isOn(room)) {
        clearRoomRoleQueue(room.name, 'remoteHarvester');
        clearRoomRoleQueue(room.name, 'remoteHauler');
    } else {
        handleRemoteHarvesters(room);
        handleRemoteHaulers(room);
    }
    noteSpent('rq.rh', room, t);

    t = Game.cpu.getUsed();
    handleRemoteBuilder(room);
    noteSpent('rq.rb', room, t);

    if (spawnState.contestedRemotes[room.name]) handleContestedRoom(room);
    noteSpent('rq.st', room, tStaff);
}

module.exports = {
    remoteCreepQueue, haulCarryCap, fitHaulBody, sourceNeedsHaulerSpawn,
    assignedRemoteNeedsPatrol, handleInvaderCore,
    skShouldQueueGuard, staffSkRoom, skCivilianPaper, queueSkGuard,
    refreshRemoteRoomTargets,
    refreshWorkStats,
    resetRefreshWorkStats,
    resetRefreshHeap,
    REFRESH_CPU_CAP,
    REFRESH_COLD_CPU_CAP,
    REFRESH_CYCLE_CAP,
    DISCOVERY_BATCH,
};
