/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const generator = require('module.bodyGenerator');
const {launchPull, decayLevel} = require('hcCombatAdapt');

const CREEP_COUNT_CACHE = {counts: {}, tick: 0, harvesterBySource: {}};
const SQUAD_STAT_CACHE = {tick: 0, stats: {}};

function getWaitForSquadStats(creep) {
    if (SQUAD_STAT_CACHE.tick !== Game.time) {
        SQUAD_STAT_CACHE.tick = Game.time;
        SQUAD_STAT_CACHE.stats = {};
    }
    const leader = creep.memory.leader ? creep : (Game.getObjectById(creep.memory.groupLeader) || creep);
    const key = leader.id;
    if (SQUAD_STAT_CACHE.stats[key]) return SQUAD_STAT_CACHE.stats[key];

    let live = 1;
    let minTTL = leader.spawning ? Infinity : (leader.ticksToLive || Infinity);
    for (const id of leader.memory.squadMembers || []) {
        const m = Game.getObjectById(id);
        if (!m) continue;
        live++;
        const t = m.spawning ? Infinity : (m.ticksToLive || Infinity);
        if (t < minTTL) minTTL = t;
    }
    const stats = {live, minTTL};
    SQUAD_STAT_CACHE.stats[key] = stats;
    return stats;
}

let launchPullTick = -1;
let launchPullByDest = null;

function militaryLaunchPull(destination) {
    if (!destination) return 0;
    if (launchPullTick !== Game.time) {
        launchPullTick = Game.time;
        launchPullByDest = {};
    }
    const cached = launchPullByDest[destination];
    if (cached != null) return cached;
    let pull = 0;
    const op = Memory.targetRooms && Memory.targetRooms[destination];
    if (op && op.esc && (op.type === 'roomDenial' || op.type === 'stronghold')) {
        const d = decayLevel(op.esc, op.escAt, Game.time);
        if (op.esc !== d.level) op.esc = d.level || undefined;
        if (d.level) {
            if (op.escAt !== d.at) op.escAt = d.at;
        } else if (op.escAt) {
            op.escAt = undefined;
        }
        pull = launchPull(d.level);
    }
    launchPullByDest[destination] = pull;
    return pull;
}

function waitForReplacementLeadTime(creep, waitFor) {
    const dest = creep.memory.destination;
    const origin = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
    const distance = (dest && origin) ? Game.map.getRoomLinearDistance(origin, dest) * 50 : 0;
    const bodyLen = (creep.body && creep.body.length) || 50;
    const spawnWaves = Math.max(1, Math.ceil(waitFor / 2));
    return 3 * bodyLen * spawnWaves + distance + 80 + militaryLaunchPull(dest);
}

// Uncommitted waitFor bodies all count so remaining = waitFor - live.
// Hiding split pairs used to queue extras that bound into a 5–6 body blob.
// Committed: fill the cap only while at committedSize and outside replacement
// lead time; remnants and dying waves drop out so a new group can form at home.
function waitForSquadCountsTowardCap(creep) {
    if (creep.memory.recycling) return false;
    const misc = creep.memory.misc || {};
    const committed = !!(misc.sealed || creep.memory.initialFormUp);
    if (!committed) return true;
    const fullSize = misc.committedSize;
    if (!fullSize) return false;
    const stats = getWaitForSquadStats(creep);
    if (stats.live < fullSize) return false;
    if (stats.minTTL <= waitForReplacementLeadTime(creep, fullSize)) return false;
    return true;
}

// World construction already walks Game.creeps. begin/note/finish fill this
// cache on that walk. updateCreepCountCache is the same rules, used when the
// constructor did not finish (and by the comparison test).
function beginCreepCensus() {
    if (CREEP_COUNT_CACHE.tick === Game.time) return false;
    CREEP_COUNT_CACHE.counts = {};
    CREEP_COUNT_CACHE.harvesterBySource = {};
    const keyCache = CREEP_COUNT_CACHE.keysByName || (CREEP_COUNT_CACHE.keysByName = {});
    const gen = (CREEP_COUNT_CACHE.keyGen || 0) + 1;
    CREEP_COUNT_CACHE.keyGen = gen;
    CREEP_COUNT_CACHE.remoteScan = {};
    CREEP_COUNT_CACHE._keyCache = keyCache;
    CREEP_COUNT_CACHE._gen = gen;
    CREEP_COUNT_CACHE._building = true;
    CREEP_COUNT_CACHE._buildTick = Game.time;
    CREEP_COUNT_CACHE._cpu = 0;
    return true;
}

function noteCreepCensus(creep) {
    if (!CREEP_COUNT_CACHE._building || CREEP_COUNT_CACHE._buildTick !== Game.time) return;
    if (!creep || !creep.my) return;
    // Recycling is walking home. Counting it as the live slot delayed
    // SKAttacker restaff until the old body reached a spawn.
    // Idle military is parked for the next spawn. Counting it filled the slot.
    if (creep.memory.recycling || creep.memory.idleMil) return;
    const t0 = Game.cpu.getUsed();
    processCreepForCache(
        CREEP_COUNT_CACHE.counts,
        creep,
        CREEP_COUNT_CACHE._keyCache,
        CREEP_COUNT_CACHE._gen
    );
    indexRemoteCreep(CREEP_COUNT_CACHE.remoteScan, creep);
    if (creep.memory.role === 'remoteHarvester') {
        const sourceId = creep.memory.other && creep.memory.other.source;
        if (sourceId) CREEP_COUNT_CACHE.harvesterBySource[sourceId] = creep;
    }
    CREEP_COUNT_CACHE._cpu += Game.cpu.getUsed() - t0;
}

function finishCreepCensus() {
    if (!CREEP_COUNT_CACHE._building || CREEP_COUNT_CACHE._buildTick !== Game.time) return false;
    const gen = CREEP_COUNT_CACHE._gen;
    const keyCache = CREEP_COUNT_CACHE._keyCache;
    if (gen % 100 === 0) {
        for (const name in keyCache) {
            if (keyCache[name].gen !== gen) delete keyCache[name];
        }
    }
    CREEP_COUNT_CACHE._building = false;
    CREEP_COUNT_CACHE.tick = Game.time;
    if (typeof noteHot === 'function') noteHot('cnt', 'emp', CREEP_COUNT_CACHE._cpu || 0);
    return true;
}

function updateCreepCountCache() {
    if (CREEP_COUNT_CACHE.tick === Game.time) return;
    beginCreepCensus();
    for (const name in Game.creeps) noteCreepCensus(Game.creeps[name]);
    finishCreepCensus();
}

function censusSnapshot() {
    const harvesters = {};
    const bySource = CREEP_COUNT_CACHE.harvesterBySource || {};
    for (const id in bySource) {
        harvesters[id] = bySource[id] && bySource[id].name;
    }
    const scan = {};
    const remote = CREEP_COUNT_CACHE.remoteScan || {};
    for (const colony in remote) {
        const bucket = remote[colony];
        const haulers = {};
        const byHaul = bucket.haulersBySource || {};
        for (const sid in byHaul) {
            haulers[sid] = byHaul[sid].map(creep => creep.name);
        }
        scan[colony] = {
            harvesters: (bucket.harvesters || []).map(creep => creep.name),
            haulersBySource: haulers,
            occupiedSources: [...bucket.occupiedSources].sort(),
            liveRemoteRooms: [...bucket.liveRemoteRooms].sort(),
        };
    }
    return {counts: CREEP_COUNT_CACHE.counts, harvesters, scan};
}

function getRemoteHarvesterForSource(sourceId) {
    if (!sourceId) return undefined;
    updateCreepCountCache();
    return CREEP_COUNT_CACHE.harvesterBySource[sourceId];
}

function ensureRemoteScanBucket(scan, colony) {
    let bucket = scan[colony];
    if (!bucket) {
        bucket = scan[colony] = {
            harvesters: [],
            haulersBySource: {},
            occupiedSources: new Set(),
            liveRemoteRooms: new Set(),
        };
    }
    return bucket;
}

function indexRemoteCreep(scan, creep) {
    const colony = creep.memory.colony;
    if (!colony) return;
    const role = creep.memory.role;
    if (role === 'remoteHarvester') {
        const bucket = ensureRemoteScanBucket(scan, colony);
        const source = creep.memory.other && creep.memory.other.source;
        if (source) {
            bucket.occupiedSources.add(source);
            bucket.harvesters.push(creep);
        }
        if (creep.memory.destination) bucket.liveRemoteRooms.add(creep.memory.destination);
    } else if (role === 'reserver' && creep.memory.destination) {
        ensureRemoteScanBucket(scan, colony).liveRemoteRooms.add(creep.memory.destination);
    } else if (role === 'remoteHauler') {
        const other = creep.memory.other;
        const sid = other && other.source;
        if (!sid) return;
        const bucket = ensureRemoteScanBucket(scan, colony);
        if (!bucket.haulersBySource[sid]) bucket.haulersBySource[sid] = [];
        bucket.haulersBySource[sid].push(creep);
        if (other.remoteRoom) bucket.liveRemoteRooms.add(other.remoteRoom);
    }
}

function getColonyRemoteCreepScan() {
    updateCreepCountCache();
    return CREEP_COUNT_CACHE.remoteScan || {};
}

function primeCreepCounts() {
    updateCreepCountCache();
}

function countKeySig(role, room, colony, destination, operation, assignment, waveSize, loadout) {
    return role + '|' + room + '|' + colony + '|' + destination + '|' + operation + '|' + assignment + '|' + waveSize + '|' + (loadout || '');
}

function buildCountKeys(role, room, colony, destination, operation, assignment, waveSize, loadout) {
    const keys = [
        `${role}_noDest_noOp_noColony`,
    ];
    if (!destination || destination === room) {
        keys.push(`${role}_${room}_noDest_noOp`);
    }
    if (operation) {
        if (!destination || destination === room) {
            keys.push(`${role}_${room}_noDest_${operation}`);
        }
        keys.push(`${role}_noDest_${operation}`);
    }
    if (assignment) keys.push(`${role}_${assignment}`);
    if (destination) keys.push(`${role}_${destination}_noOp`);
    if (destination && operation) keys.push(`${role}_${destination}_${operation}`);
    if (colony) keys.push(`${role}_noDest_noOp_${colony}`);
    if (waveSize > 1) {
        if (destination) keys.push(`${role}_${destination}_noOp_w:${waveSize}`);
        if (operation) keys.push(`${role}_noDest_${operation}_w:${waveSize}`);
        if (destination && operation) keys.push(`${role}_${destination}_${operation}_w:${waveSize}`);
    }
    if (loadout && destination && operation) {
        keys.push(`${role}_${destination}_${operation}_l:${loadout}`);
        if (waveSize > 1) {
            keys.push(`${role}_${destination}_${operation}_w:${waveSize}_l:${loadout}`);
        }
    }
    return keys;
}

function processCreepForCache(counts, creep, keyCache, gen) {
    const waitFor = creep.memory.misc && creep.memory.misc.waitFor;
    if ((waitFor > 1 || (creep.memory.misc && creep.memory.misc.sealed) || creep.memory.initialFormUp)
        && !waitForSquadCountsTowardCap(creep)) {
        return;
    }
    const role = creep.memory.oldRole || creep.memory.role || '';
    const destination = creep.memory.destination || creep.room.name;
    const room = creep.room.name || creep.memory.colony;
    const colony = creep.memory.colony || creep.room.name;
    const operation = creep.memory.operation || '';
    const assignment = creep.memory.assignment
        || (creep.memory.other && creep.memory.other.source)
        || '';
    const waveSize = creepWaveSize(creep);
    const loadout = creep.memory.misc && creep.memory.misc.loadout;
    const sig = countKeySig(role, room, colony, destination, operation, assignment, waveSize, loadout);
    let cached = keyCache[creep.name];
    if (!cached || cached.sig !== sig) {
        cached = keyCache[creep.name] = {
            sig,
            keys: buildCountKeys(role, room, colony, destination, operation, assignment, waveSize, loadout)
        };
    }
    cached.gen = gen;

    const ttl = creep.spawning ? Infinity : (creep.ticksToLive || Infinity);
    const bodyLen = creep.body.length;
    const dest = creep.memory.destination;
    const atDest = !!(dest && !creep.spawning && creep.room.name === dest);
    const keys = cached.keys;
    for (let i = 0; i < keys.length; i++) {
        incrementCreepCount(counts, keys[i], ttl, bodyLen, atDest);
    }
}

function incrementCreepCount(counts, key, ttl, bodyLen, atDest) {
    let entry = counts[key];
    if (!entry) {
        entry = counts[key] = {count: 0, minTTL: Infinity, bodyLen: 0, minTTLAtDest: Infinity, bodyLenAtDest: 0};
    }
    entry.count++;
    if (ttl < entry.minTTL) {
        entry.minTTL = ttl;
        entry.bodyLen = bodyLen;
    }
    if (atDest && ttl < entry.minTTLAtDest) {
        entry.minTTLAtDest = ttl;
        entry.bodyLenAtDest = bodyLen;
    }
}

function creepWaveSize(creep) {
    const misc = creep.memory.misc || {};
    if (misc.committedSize) return misc.committedSize;
    return misc.waitFor || 0;
}

function countLookupKey(role, room, destination, operation, colony, assignment, waitFor, loadout) {
    const colonyKey = colony && (typeof colony === 'string' ? colony : colony.name);
    let key;
    if (assignment) key = `${role}_${assignment}`;
    else if (!destination && !operation && !assignment && colonyKey) key = `${role}_noDest_noOp_${colonyKey}`;
    else if (!destination && !operation && !assignment && room) key = `${role}_${room.name}_noDest_noOp`;
    else if (room && operation && !destination && !assignment) key = `${role}_${room.name}_noDest_${operation}`;
    else if (destination && !operation) key = `${role}_${destination}_noOp`;
    else if (!destination && operation) key = `${role}_noDest_${operation}`;
    else if (destination && operation) key = `${role}_${destination}_${operation}`;
    else if (!destination && !operation && !room) key = `${role}_noDest_noOp_noColony`;
    else return '';
    if (waitFor > 1 && !assignment && (destination || operation)) key += `_w:${waitFor}`;
    if (loadout && destination && operation) key += `_l:${loadout}`;
    return key;
}

function getCreepCount(room = undefined, role, destination = undefined, operation = undefined, colony = undefined, assignment = undefined, waitFor = undefined, loadout = undefined) {
    updateCreepCountCache();
    const key = countLookupKey(role, room, destination, operation, colony, assignment, waitFor, loadout);
    if (!key) return 0;
    const data = CREEP_COUNT_CACHE.counts[key];
    return data ? data.count : 0;
}

const REPLACEMENT_BUFFER = 80;
const RESERVER_OVERLAP = 80;
const TICKS_PER_ROOM = 50;

function replacementOrigin(room, colony, destination) {
    const colonyKey = colony && (typeof colony === 'string' ? colony : colony.name);
    if (colonyKey) return colonyKey;
    if (room) return typeof room === 'string' ? room : room.name;
    if (destination) return findClosestOwnedRoom(destination, false, MAX_LEVEL);
    return undefined;
}

function replacementHops(origin, destination) {
    if (!origin || !destination || origin === destination) return 0;
    let hops = Game.map.getRoomLinearDistance(origin, destination);
    try {
        const {getMiningRouteRooms} = require('remoteMining');
        const route = getMiningRouteRooms(origin, destination);
        if (route && route.length) hops = Math.max(hops, route.length);
    } catch (e) { /* route cache unavailable */ }
    return hops;
}

function replacementLeadTime(role, bodyLen, origin, destination) {
    const spawnTime = 3 * (bodyLen || 1);
    // CLAIM TTL is 600. spawn+travel+80 was 250–320 live overlap (two walkers
    // for half a life). Cap overlap at spawn+80; travelers are ignored via minTTLAtDest.
    if (role === 'reserver') return spawnTime + RESERVER_OVERLAP;
    // Same-room 0-MOVE: spawn + tow to the pad while the incumbent still
    // harvests. 50 ticks missed the truck when it was across the bunker.
    if (role === 'stationaryHarvester') return spawnTime + 120;
    // Keeper guard and its ranged follower. Lead is spawn time plus the
    // walk, plus a small margin. A sample longer than that walk is ignored.
    if (role === 'SKAttacker' || role === 'invaderKillerSk') {
        const hopTravel = (replacementHops(origin, destination) + 1) * TICKS_PER_ROOM;
        try {
            const mining = require('remoteMining');
            return mining.skGuardReplaceLead(
                bodyLen || mining.SK_GUARD_BODY_PARTS,
                mining.skMeasuredTravel(destination),
                hopTravel
            );
        } catch (e) {
            return spawnTime + hopTravel + 40;
        }
    }
    // +1 hop: walk from spawn to the colony exit (linear distance ignores that).
    const travel = (replacementHops(origin, destination) + 1) * TICKS_PER_ROOM;
    let pull = 0;
    if (destination && (role === 'longbow' || role === 'longbowSquad' || role === 'siegeDuo' || role === 'attacker')) {
        pull = militaryLaunchPull(destination);
    }
    return spawnTime + travel + REPLACEMENT_BUFFER + pull;
}

function creepExpiringSoon(room = undefined, role, destination = undefined, operation = undefined, colony = undefined, assignment = undefined, waitFor = undefined, loadout = undefined) {
    updateCreepCountCache();
    const key = countLookupKey(role, room, destination, operation, colony, assignment, waitFor, loadout);
    if (!key) return false;

    const data = CREEP_COUNT_CACHE.counts[key];
    if (!data || data.count <= 0 || data.minTTL === Infinity) return false;

    // A spawning body has no TTL, so minTTL stays on the camped guard.
    // A queued body is not in the count yet. Either one is the replacement.
    if ((role === 'SKAttacker' || role === 'invaderKillerSk') && destination) {
        try {
            if (require('remoteMining').skReplacementInFlight(role, destination)) return false;
        } catch (e) { /* keep the TTL check */ }
    }

    let ttl = data.minTTL;
    let bodyLen = data.bodyLen;
    if (role === 'reserver' || role === 'remoteHarvester' || role === 'reactorClaimer') {
        // Don't stack a second walker while the live one is still in transit.
        // reactorClaimer lives 600; hops*50 lead time is >600 so every
        // fresh body looked "expiring" and a second one queued on the pad.
        if (data.minTTLAtDest === Infinity) return false;
        ttl = data.minTTLAtDest;
        bodyLen = data.bodyLenAtDest || bodyLen;
    }

    const origin = replacementOrigin(room, colony, destination);
    return ttl <= replacementLeadTime(role, bodyLen, origin, destination);
}

function getBodyAbilityPower(room, role) {
    const generated = new generator(room.level, role, room).generateBody();
    return abilityPower(generated.body);
}


function haulerCarryCapacity(creep) {
    if (creep.spawning) {
        let carry = 0;
        for (let i = 0; i < creep.body.length; i++) {
            if (creep.body[i].type === CARRY) carry++;
        }
        return carry * CARRY_CAPACITY;
    }
    return creep.getActiveBodyparts(CARRY) * CARRY_CAPACITY;
}

function invalidateCreepCountCache() {
    CREEP_COUNT_CACHE.tick = 0;
    SQUAD_STAT_CACHE.tick = 0;
}

module.exports = {
    getCreepCount,
    getRemoteHarvesterForSource,
    getColonyRemoteCreepScan,
    primeCreepCounts,
    beginCreepCensus,
    noteCreepCensus,
    finishCreepCensus,
    censusSnapshot,
    creepExpiringSoon,
    getBodyAbilityPower,
    haulerCarryCapacity,
    invalidateCreepCountCache,
};