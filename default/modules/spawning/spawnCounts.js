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

function creepCountSnapshotValid() {
    return !!(CREEP_COUNT_CACHE.contribByName && CREEP_COUNT_CACHE.keyMembers
        && CREEP_COUNT_CACHE.snapshotTick === CREEP_COUNT_CACHE.tick);
}

function creepCountCacheMatchesSnapshot() {
    const counts = CREEP_COUNT_CACHE.counts || {};
    const keyMembers = CREEP_COUNT_CACHE.keyMembers || {};
    const contribByName = CREEP_COUNT_CACHE.contribByName || {};
    const harvesterBySource = CREEP_COUNT_CACHE.harvesterBySource || {};
    for (const key in counts) {
        const members = keyMembers[key];
        const memberCount = members ? Object.keys(members).length : 0;
        if (!counts[key] || counts[key].count !== memberCount) return false;
    }
    for (const key in keyMembers) {
        if (!counts[key]) return false;
        for (const name in keyMembers[key]) {
            if (!contribByName[name]) return false;
        }
    }
    for (const sourceId in harvesterBySource) {
        const creep = harvesterBySource[sourceId];
        const contrib = creep && contribByName[creep.name];
        if (!contrib || contrib.sourceId !== sourceId) return false;
    }
    for (const name in contribByName) {
        const sourceId = contribByName[name].sourceId;
        if (!sourceId) continue;
        const creep = harvesterBySource[sourceId];
        const contrib = creep && contribByName[creep.name];
        if (!contrib || contrib.sourceId !== sourceId) return false;
    }
    return true;
}

function markCountKeysDirty(dirtyKeys, keys) {
    for (let i = 0; i < keys.length; i++) dirtyKeys[keys[i]] = true;
}

function recomputeCountKey(key) {
    const counts = CREEP_COUNT_CACHE.counts;
    const members = CREEP_COUNT_CACHE.keyMembers[key];
    const contribByName = CREEP_COUNT_CACHE.contribByName;
    if (!members) {
        delete counts[key];
        return;
    }
    let count = 0, minTTL = Infinity, bodyLen = 0, minTTLAtDest = Infinity, bodyLenAtDest = 0;
    let minOrder = Infinity, minOrderAtDest = Infinity;
    for (const name in members) {
        const contrib = contribByName[name];
        if (!contrib) continue;
        count++;
        if (contrib.ttl < minTTL || (contrib.ttl === minTTL && contrib.order < minOrder)) {
            minTTL = contrib.ttl;
            bodyLen = contrib.bodyLen;
            minOrder = contrib.order;
        }
        if (contrib.atDest && (contrib.ttl < minTTLAtDest
            || (contrib.ttl === minTTLAtDest && contrib.order < minOrderAtDest))) {
            minTTLAtDest = contrib.ttl;
            bodyLenAtDest = contrib.bodyLen;
            minOrderAtDest = contrib.order;
        }
    }
    if (!count) {
        delete counts[key];
        delete CREEP_COUNT_CACHE.keyMembers[key];
        return;
    }
    counts[key] = {
        count: count,
        minTTL: minTTL,
        bodyLen: bodyLen,
        minTTLAtDest: minTTLAtDest,
        bodyLenAtDest: bodyLenAtDest
    };
}

function addCreepCountContribution(name, contrib, dirtyKeys) {
    const keyMembers = CREEP_COUNT_CACHE.keyMembers;
    CREEP_COUNT_CACHE.contribByName[name] = contrib;
    for (let i = 0; i < contrib.keys.length; i++) {
        const key = contrib.keys[i];
        const members = keyMembers[key] || (keyMembers[key] = {});
        members[name] = true;
        if (dirtyKeys) dirtyKeys[key] = true;
        else recomputeCountKey(key);
    }
}

function removeCreepCountContribution(name, dirtyKeys) {
    const contrib = CREEP_COUNT_CACHE.contribByName[name];
    if (!contrib) return false;
    delete CREEP_COUNT_CACHE.contribByName[name];
    const keyMembers = CREEP_COUNT_CACHE.keyMembers;
    for (let i = 0; i < contrib.keys.length; i++) {
        const key = contrib.keys[i];
        const members = keyMembers[key];
        if (!members) continue;
        delete members[name];
        if (dirtyKeys) dirtyKeys[key] = true;
        else recomputeCountKey(key);
    }
    return true;
}

function sameCreepContribution(a, b) {
    if (!a || !b) return false;
    const fields = ['role', 'room', 'colony', 'destination', 'operation', 'assignment', 'waveSize', 'loadout', 'sourceId'];
    for (let i = 0; i < fields.length; i++) {
        if (a[fields[i]] !== b[fields[i]]) return false;
    }
    if (!a.keys || !b.keys || a.keys.length !== b.keys.length) return false;
    for (let i = 0; i < a.keys.length; i++) {
        if (a.keys[i] !== b.keys[i]) return false;
    }
    return true;
}

function rebuildRemoteScanForCache() {
    const remoteScan = {};
    const contribByName = CREEP_COUNT_CACHE.contribByName;
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        if (!creep || !creep.my || !contribByName[name]) continue;
        indexRemoteCreep(remoteScan, creep);
    }
    CREEP_COUNT_CACHE.remoteScan = remoteScan;
}

function rebuildHarvesterBySourceForCache() {
    const harvesterBySource = {};
    const contribByName = CREEP_COUNT_CACHE.contribByName;
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        const contrib = creep && contribByName[name];
        if (!contrib || !contrib.sourceId) continue;
        harvesterBySource[contrib.sourceId] = creep;
    }
    CREEP_COUNT_CACHE.harvesterBySource = harvesterBySource;
}

function cleanupCreepCountKeyCache(keyCache, gen) {
    if (gen % 100 === 0) {
        for (const name in keyCache) {
            if (keyCache[name].gen !== gen) delete keyCache[name];
        }
    }
}

function fullRebuildCreepCountCache(currentTick, keyCache, gen, t0) {
    CREEP_COUNT_CACHE.counts = {};
    CREEP_COUNT_CACHE.keyMembers = {};
    CREEP_COUNT_CACHE.contribByName = {};
    const harvesterBySource = CREEP_COUNT_CACHE.harvesterBySource = {};
    const remoteScan = CREEP_COUNT_CACHE.remoteScan = {};
    let order = 0;
    for (const name in Game.creeps) {
        const creepOrder = order++;
        const creep = Game.creeps[name];
        if (!creep || !creep.my) continue;
        const mem = creep.memory;
        if (mem.recycling || mem.idleMil) continue;
        const contrib = processCreepForCache(null, creep, keyCache, gen, creepOrder);
        if (!contrib) continue;
        addCreepCountContribution(name, contrib);
        indexRemoteCreep(remoteScan, creep);
        if (contrib.sourceId) harvesterBySource[contrib.sourceId] = creep;
    }
    CREEP_COUNT_CACHE.tick = currentTick;
    CREEP_COUNT_CACHE.snapshotTick = currentTick;
    if (typeof noteHot === 'function') noteHot('cnt', 'emp', Game.cpu.getUsed() - t0);
}

function updateCreepCountCache() {
    const currentTick = Game.time;
    if (CREEP_COUNT_CACHE.tick === currentTick) return;
    const t0 = Game.cpu.getUsed();

    const keyCache = CREEP_COUNT_CACHE.keysByName || (CREEP_COUNT_CACHE.keysByName = {});
    const gen = (CREEP_COUNT_CACHE.keyGen || 0) + 1;
    CREEP_COUNT_CACHE.keyGen = gen;

    const canIncrement = creepCountSnapshotValid()
        && CREEP_COUNT_CACHE.tick === currentTick - 1
        && creepCountCacheMatchesSnapshot();
    if (!canIncrement) {
        fullRebuildCreepCountCache(currentTick, keyCache, gen, t0);
        cleanupCreepCountKeyCache(keyCache, gen);
        return;
    }

    const counts = CREEP_COUNT_CACHE.counts;
    for (const key in counts) {
        const entry = counts[key];
        if (entry.minTTL !== Infinity) entry.minTTL--;
        if (entry.minTTLAtDest !== Infinity) entry.minTTLAtDest--;
    }

    const contribByName = CREEP_COUNT_CACHE.contribByName;
    const dirtyKeys = {};
    const seen = {};
    const actions = [];
    let order = 0;

    // Each name is queued for removal at most once, so a creep that is both
    // excluded here and absent from the sweep below is not removed twice.
    const queueRemove = (name) => {
        if (seen[name]) return;
        seen[name] = true;
        actions.push({type: 'remove', name: name});
    };

    for (const name in Game.creeps) {
        const creepOrder = order++;
        const creep = Game.creeps[name];
        if (!creep || !creep.my) {
            queueRemove(name);
            continue;
        }
        const mem = creep.memory;
        if (mem.recycling || mem.idleMil) {
            queueRemove(name);
            continue;
        }
        const next = processCreepForCache(null, creep, keyCache, gen, creepOrder);
        if (!next) {
            queueRemove(name);
            continue;
        }
        const prev = contribByName[name];
        if (!prev) {
            actions.push({type: 'add', name: name, contrib: next});
            seen[name] = true;
            continue;
        }
        if (prev.ttl !== next.ttl || prev.bodyLen !== next.bodyLen
            || prev.atDest !== next.atDest || prev.order !== next.order) {
            markCountKeysDirty(dirtyKeys, prev.keys);
            prev.ttl = next.ttl;
            prev.bodyLen = next.bodyLen;
            prev.atDest = next.atDest;
            prev.order = next.order;
        }
        if (!sameCreepContribution(prev, next)) {
            actions.push({type: 'replace', name: name, prev: prev, contrib: next});
        }
        seen[name] = true;
    }

    for (const name in contribByName) {
        if (!seen[name]) queueRemove(name);
    }

    let remoteDirty = false;
    let harvesterDirty = false;
    for (let i = 0; i < actions.length; i++) {
        const action = actions[i];
        if (action.type === 'remove') {
            if (removeCreepCountContribution(action.name, dirtyKeys)) {
                remoteDirty = true;
                harvesterDirty = true;
            }
        } else if (action.type === 'add') {
            addCreepCountContribution(action.name, action.contrib, dirtyKeys);
            remoteDirty = true;
            if (action.contrib.sourceId) harvesterDirty = true;
        } else if (action.type === 'replace') {
            removeCreepCountContribution(action.name, dirtyKeys);
            addCreepCountContribution(action.name, action.contrib, dirtyKeys);
            remoteDirty = true;
            harvesterDirty = true;
        }
    }

    for (const key in dirtyKeys) recomputeCountKey(key);
    if (remoteDirty) rebuildRemoteScanForCache();
    if (harvesterDirty) rebuildHarvesterBySourceForCache();

    cleanupCreepCountKeyCache(keyCache, gen);
    CREEP_COUNT_CACHE.tick = currentTick;
    CREEP_COUNT_CACHE.snapshotTick = currentTick;
    if (typeof noteHot === 'function') noteHot('cnt', 'emp', Game.cpu.getUsed() - t0);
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
    const mem = creep.memory;
    const colony = mem.colony;
    if (!colony) return;
    const role = mem.role;
    if (role === 'remoteHarvester') {
        const bucket = ensureRemoteScanBucket(scan, colony);
        const source = mem.other && mem.other.source;
        if (source) {
            bucket.occupiedSources.add(source);
            bucket.harvesters.push(creep);
        }
        if (mem.destination) bucket.liveRemoteRooms.add(mem.destination);
    } else if (role === 'reserver' && mem.destination) {
        ensureRemoteScanBucket(scan, colony).liveRemoteRooms.add(mem.destination);
    } else if (role === 'remoteHauler') {
        const other = mem.other;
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

function processCreepForCache(counts, creep, keyCache, gen, order) {
    // One memory read and one room read per creep. The old path built an
    // 8-field string per creep per tick just to check the key cache (hot
    // tag `cnt`, ~5.7 CPU/tick at ~470 creeps); fields are compared instead.
    // The incremental cache also needs the per-creep contribution so it can
    // add/drop/rekey only changed creeps without rebuilding every bucket.
    const mem = creep.memory;
    const misc = mem.misc;
    const waitFor = misc && misc.waitFor;
    if ((waitFor > 1 || (misc && misc.sealed) || mem.initialFormUp)
        && !waitForSquadCountsTowardCap(creep)) {
        return null;
    }
    const roomName = creep.room.name;
    const role = mem.oldRole || mem.role || '';
    const destination = mem.destination || roomName;
    const room = roomName || mem.colony;
    const colony = mem.colony || roomName;
    const operation = mem.operation || '';
    const assignment = mem.assignment
        || (mem.other && mem.other.source)
        || '';
    const waveSize = misc ? (misc.committedSize || misc.waitFor || 0) : 0;
    const loadout = (misc && misc.loadout) || '';
    const sourceId = mem.role === 'remoteHarvester' ? (mem.other && mem.other.source) : '';
    let cached = keyCache[creep.name];
    if (!cached || cached.role !== role || cached.room !== room || cached.colony !== colony
        || cached.destination !== destination || cached.operation !== operation
        || cached.assignment !== assignment || cached.waveSize !== waveSize || cached.loadout !== loadout) {
        cached = keyCache[creep.name] = {
            role, room, colony, destination, operation, assignment, waveSize, loadout,
            keys: buildCountKeys(role, room, colony, destination, operation, assignment, waveSize, loadout)
        };
    }
    cached.gen = gen;

    const spawning = creep.spawning;
    const ttl = spawning ? Infinity : (creep.ticksToLive || Infinity);
    const bodyLen = creep.body.length;
    const dest = mem.destination;
    const atDest = !!(dest && !spawning && roomName === dest);
    const keys = cached.keys;
    const contribution = {
        keys: keys,
        ttl: ttl,
        bodyLen: bodyLen,
        atDest: atDest,
        sourceId: sourceId,
        order: order || 0,
        role: role,
        room: room,
        colony: colony,
        destination: destination,
        operation: operation,
        assignment: assignment,
        waveSize: waveSize,
        loadout: loadout
    };
    if (counts) {
        for (let i = 0; i < keys.length; i++) {
            incrementCreepCount(counts, keys[i], ttl, bodyLen, atDest);
        }
    }
    return contribution;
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

/**
 * spawnCreep OK is not in Game.creeps until next tick. Count it now so the
 * same-tick queue builders do not re-queue the slot it just filled.
 */
function notePendingSpawn(name, memory, body, roomName) {
    try {
        updateCreepCountCache();
        const fake = {
            name: name,
            id: undefined,
            my: true,
            spawning: true,
            memory: memory,
            body: body || [],
            room: {name: roomName},
            ticksToLive: undefined,
        };
        // Recycling and idle military are excluded from counts, as in updateCreepCountCache.
        if (!memory.recycling && !memory.idleMil) {
            processCreepForCache(CREEP_COUNT_CACHE.counts, fake,
                CREEP_COUNT_CACHE.keysByName || (CREEP_COUNT_CACHE.keysByName = {}),
                CREEP_COUNT_CACHE.keyGen || 0);
        }
        indexRemoteCreep(CREEP_COUNT_CACHE.remoteScan || (CREEP_COUNT_CACHE.remoteScan = {}), fake);
        // Keep the live harvester if one already owns the source.
        if (memory.role === 'remoteHarvester' && memory.other && memory.other.source) {
            const bySource = CREEP_COUNT_CACHE.harvesterBySource;
            if (!bySource[memory.other.source]) bySource[memory.other.source] = fake;
        }
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) log.e(`notePendingSpawn ${name}: ${e && e.message || e}`);
    }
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
    creepExpiringSoon,
    getBodyAbilityPower,
    haulerCarryCapacity,
    invalidateCreepCountCache,
    notePendingSpawn,
    // Harness only: the raw count cache.
    _cacheForTest: () => CREEP_COUNT_CACHE,
};
