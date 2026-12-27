/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Global military/auxiliary operation creep dispatch.
 */

const spawnState = require('spawnState');
const state = require('hcState');
const {getEmpireReadiness} = require('hcReadiness');
const {
    partitionHarassZones,
    planHarassAssignments,
    harassmentBudget,
    harassAssignment,
    tallyLiveHarassers,
} = require('harassUtils');
const {getCreepCount, getBodyAbilityPower} = require('spawnCounts');
const {rebuildIsSafe} = require('hcAuxiliaryOps');
const {haulersDue} = require('powerPlan');
const {queueCreepIfNeeded, pruneQueueCache, clearOpQueueRole} = require('spawnQueue');
const {buildOperationsSignature, pruneEmptyOperations, getPriority, resolvePendingAssignments} = require('spawnOperations');
const {closeTowerDump} = require('module.bodyGenerator');
const {SIEGE_REQUIRED_BOOSTS, SIEGE_OPTIONAL_BOOSTS, siegeLabBoosts, siegeMeleeLabBoosts, siegeDismantleLabBoosts} = require('bodySiegeBoosts');
const {isNukeHold} = require('hcNukes');
const {escalatedWaitFor, decayLevel} = require('hcCombatAdapt');
const militaryBudget = require('militaryBudget');
const offensiveGate = require('offensiveGate');
const {getColonyProfile} = require('module.colonyProfile');
const ExpansionControl = require('module.expansion');
const lootValue = require('lootValue');
const {commodityMinerCount} = require('module.depositEconomics');

function modeledDump(roomName, raw) {
    if (!(raw > 0)) return raw || 0;
    try {
        const dm = require('defenderModel');
        const model = dm.forRoom(roomName);
        if (dm.ready(model)) return dm.waveDump(model, raw);
    } catch (e) { /* raw tower dump */
    }
    return raw;
}

function liveEscalation(operation, roomName) {
    if (!operation) return 0;
    const intel = (typeof INTEL !== 'undefined' && roomName) ? INTEL[roomName] : null;
    const level = operation.esc || (intel && intel.esc) || 0;
    if (!level) return 0;
    const at = operation.escAt || (intel && intel.escAt) || Game.time;
    const d = decayLevel(level, at, Game.time);
    if (operation.esc !== d.level) operation.esc = d.level || undefined;
    if (d.level) {
        if (operation.escAt !== d.at) operation.escAt = d.at;
    } else if (operation.escAt) {
        operation.escAt = undefined;
    }
    if (intel) {
        if (d.level) {
            if (intel.esc !== d.level) intel.esc = d.level;
            if (intel.escAt !== d.at) intel.escAt = d.at;
        } else if (intel.esc) {
            delete intel.esc;
            delete intel.escAt;
        }
    }
    return d.level;
}

function unownedNeighborRemotes(roomName) {
    // roomExits is the cached map-exit lookup (stable map data, already cached).
    // Fall back to the raw API only when the cache helper is not loaded.
    const exits = (typeof roomExits === 'function' ? roomExits(roomName) : Game.map.describeExits(roomName));
    if (!exits) return [];
    const remotes = [];
    const neighbors = Object.values(exits);
    for (let i = 0; i < neighbors.length; i++) {
        const r = neighbors[i];
        const intel = typeof INTEL !== 'undefined' ? INTEL[r] : null;
        if (intel && intel.owner) continue;
        // Same cached lookup for the neighbor degree test (stable map data).
        const remoteExits = (typeof roomExits === 'function' ? roomExits(r) : Game.map.describeExits(r));
        if (!remoteExits || Object.values(remoteExits).length <= 1) continue;
        remotes.push(r);
    }
    return remotes;
}

function clearRoomDenialCombatQueue(key) {
    clearOpQueueRole('longbow', key, 'roomDenial');
    clearOpQueueRole('longbowSquad', key, 'roomDenial');
    clearOpQueueRole('siegeDuo', key, 'roomDenial');
    clearOpQueueRole('longbow', key, 'remoteDenial');
    clearOpQueueRole('longbowSquad', key, 'remoteDenial');
}

function siegeLaunchPlan(operation, key) {
    try {
        const pick = require('siegePick');
        const intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
        const plan = pick.safePlan(intel, Game.time);
        if (plan !== 't3') return plan;
        const fizz = typeof Memory !== 'undefined' && Memory._siegeFizzle && Memory._siegeFizzle[key];
        const lost = fizz && fizz.n > ((operation && operation.fizzleAtWave) || 0);
        if (!pick.waveDue(operation && operation.lastWave, Game.time, lost)) return 'wait';
        return 't3';
    } catch (e) {
        return 't3';
    }
}

function siegeWaveReady(key, operation, loadout, waitFor) {
    try {
        require('siegeTile').remember(key, 0);
    } catch (e) { /* vision can wait */
    }
    let ready = true;
    try {
        ready = require('siegeReserve').readyToQueue(key, loadout, waitFor);
    } catch (e) {
        ready = true;
    }
    let why = '';
    try { why = require('siegeReserve').stampQueueWhy; } catch (e) { why = ''; }
    const note = (reason) => { if (typeof why === 'function') why(key, reason); };
    const prev = (typeof Memory !== 'undefined' && Memory._siegeQueueWhy && Memory._siegeQueueWhy[key]) || '';
    if (ready) {
        note('siegeWaveReady ' + loadout + ' wait=' + waitFor + ' | ' + prev);
        return true;
    }
    // Members already on the pad boosted out of this wave's stock, so the
    // room no longer covers a full wave. Keep the rest queued; the hold
    // above still pulls what they need.
    const forming = militaryBudget.opCounts(key, operation).forming || 0;
    if (forming > 0) {
        note('siegeWaveReady forming=' + forming + ' ' + loadout);
        return true;
    }
    note('siegeWaveReady cleared ' + loadout + ' wait=' + waitFor + ' | ' + prev);
    clearOpQueueRole('longbowSquad', key, operation);
    clearOpQueueRole('longbow', key, operation);
    return false;
}

// Boost requirement from the tower/heal model (siegeReserve). Falls back to
// the full T3 requirement when the model cannot run.
function assignBoostTier(operation, intel, key) {
    try {
        return require('siegeReserve').assignSiegeBoosts(
            operation, intel, key, SIEGE_REQUIRED_BOOSTS, SIEGE_OPTIONAL_BOOSTS);
    } catch (e) {
        operation.boostTier = 't3';
        operation.boosts = SIEGE_REQUIRED_BOOSTS.slice();
        operation.optionalBoosts = SIEGE_OPTIONAL_BOOSTS.slice();
        return null;
    }
}

function queueSiegeClose(key, priority, waitFor, operation, loadout, unboosted) {
    const dismantle = loadout === 'dismantle';
    queueCreepIfNeeded({
        role: 'longbowSquad',
        priority,
        numberNeeded: waitFor,
        destination: key,
        closestRoom: true,
        operation: operation,
        misc: {
            waitFor: waitFor,
            boosts: unboosted ? [] : (dismantle ? siegeDismantleLabBoosts() : siegeMeleeLabBoosts()),
            loadout: dismantle ? 'dismantle' : 'melee',
        }
    });
}

function closeLoadout(creepHeavy) {
    try {
        const shape = require('siegeSquad');
        if (typeof MAX_LEVEL === 'undefined' || MAX_LEVEL < 7) return 'ranged';
        return shape.weaponLoadout(
            shape.empireTier(shape.ATTACK_CHAIN),
            shape.empireTier(shape.DISMANTLE_CHAIN),
            creepHeavy
        );
    } catch (e) {
        return 'dismantle';
    }
}

function dropPressQueue(cache, key, keep) {
    if (!cache) return;
    for (const id in cache) {
        const entry = cache[id];
        if (!entry || entry.operation !== 'remoteDenial' || !entry.misc || !entry.misc.press) continue;
        const parent = entry.other && entry.other.opRoom;
        if (parent !== key) continue;
        if (keep && keep[entry.assignment]) continue;
        delete cache[id];
    }
}

function clearStalePress(key, jobs) {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return;
    const keep = Object.create(null);
    for (let i = 0; i < jobs.length; i++) keep[jobs[i].assignment] = true;
    dropPressQueue(CREEP_QUEUES.global, key, keep);
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global') continue;
        dropPressQueue(CREEP_QUEUES[roomName], key, keep);
    }
}

// Per-remote decon, raid, camp, or claim. Falls back to one roaming longbow
// when intel has nothing to send. Spawn gates still apply at the spawn.
function queueRemotePressureBody(key, priority, wideFallback) {
    let plan = null;
    try {
        plan = require('remotePressure').plan(key);
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) log.e('remotePressure plan ' + (e && e.message || e));
        plan = null;
    }
    const jobs = plan && plan.jobs || [];
    if (!jobs.length) {
        clearStalePress(key, []);
        const remotes = unownedNeighborRemotes(key);
        if (!remotes.length) {
            clearOpQueueRole('longbow', key, 'remoteDenial');
            return;
        }
        queueCreepIfNeeded({
            role: 'longbow',
            priority: priority,
            numberNeeded: wideFallback && remotes.length >= 2 ? 2 : 1,
            destination: key,
            misc: {remotes: remotes},
            closestRoom: true,
            operation: 'remoteDenial'
        });
        return;
    }
    // The roaming longbow uses this destination. Press bodies use the remote.
    clearOpQueueRole('longbow', key, 'remoteDenial');
    clearStalePress(key, jobs);
    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        queueCreepIfNeeded({
            role: job.role,
            priority: priority,
            numberNeeded: job.count || 1,
            destination: job.remote,
            closestRoom: true,
            operation: 'remoteDenial',
            assignment: job.assignment,
            misc: {press: job.mode},
            other: {opRoom: key},
        });
    }
}

function queueRemotePressure(key, priority, wideFallback) {
    try {
        queueRemotePressureBody(key, priority, wideFallback);
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) log.e('remotePressure queue ' + (e && e.message || e));
    }
}

// Unboosted press on the dest's remotes while a siege is up. Independent
// (no waitFor): a forming duo on this dest is not this wave.
function queueSiegeRemotePressure(key, priority) {
    queueRemotePressure(key, priority + 4, true);
}

let rebuildVisibleTick = -1;
const rebuildVisibleByRoom = Object.create(null);
let rebuildCreepScanTick = -1;
let rebuildCreepHostilesByRoom = null;
let rebuildEscortLiveTick = -1;
const rebuildEscortLiveByRoom = Object.create(null);
let rebuildNeedsEscortTick = -1;
const rebuildNeedsEscortByRoom = Object.create(null);

function rebuildHostilesFromGameCreeps() {
    if (typeof Game === 'undefined') return Object.create(null);
    if (rebuildCreepScanTick === Game.time && rebuildCreepHostilesByRoom) return rebuildCreepHostilesByRoom;
    rebuildCreepScanTick = Game.time;
    const byRoom = Object.create(null);
    if (Game.creeps) {
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (!c || !c.pos || c.my) continue;
            if (typeof MY_USERNAME !== 'undefined' && c.owner && c.owner.username === MY_USERNAME) continue;
            const roomName = c.pos.roomName;
            if (!roomName) continue;
            if (!byRoom[roomName]) byRoom[roomName] = [];
            byRoom[roomName].push(c);
        }
    }
    rebuildCreepHostilesByRoom = byRoom;
    return byRoom;
}

function rebuildBodyHasArmedPart(body) {
    if (!Array.isArray(body) || !body.length) return false;
    const atkType = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
    const rangedType = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    for (let j = 0; j < body.length; j++) {
        const p = body[j];
        const type = typeof p === 'string' ? p : (p && p.type);
        const hits = (p && typeof p === 'object') ? p.hits : undefined;
        if ((hits == null || hits > 0) && (type === atkType || type === rangedType)) return true;
    }
    return false;
}

function rebuildVisibleArmedCount(roomName) {
    if (!roomName || typeof Game === 'undefined') return 0;
    if (rebuildVisibleTick !== Game.time) {
        rebuildVisibleTick = Game.time;
        for (const k in rebuildVisibleByRoom) delete rebuildVisibleByRoom[k];
    }
    if (roomName in rebuildVisibleByRoom) return rebuildVisibleByRoom[roomName];
    let count = 0;
    const room = Game.rooms && Game.rooms[roomName];
    if (room) {
        let hostiles = null;
        if (Array.isArray(room.hostileCreeps)) {
            hostiles = room.hostileCreeps;
        } else if (typeof room.find === 'function' && typeof FIND_HOSTILE_CREEPS !== 'undefined') {
            try { hostiles = room.find(FIND_HOSTILE_CREEPS); } catch (e) { hostiles = null; }
        }
        const seenIds = Object.create(null);
        const considerHostile = (h) => {
            if (!h) return;
            const dedupeKey = h.id || h.name;
            if (dedupeKey) {
                if (seenIds[dedupeKey]) return;
                seenIds[dedupeKey] = 1;
            }
            if (!Array.isArray(h.body) || !h.body.length) { count++; return; }
            if (rebuildBodyHasArmedPart(h.body)) count++;
        };
        if (Array.isArray(hostiles)) {
            for (let i = 0; i < hostiles.length; i++) considerHostile(hostiles[i]);
        }
        if (count === 0) {
            const byRoom = rebuildHostilesFromGameCreeps();
            const extra = byRoom[roomName] || [];
            for (let i = 0; i < extra.length; i++) considerHostile(extra[i]);
        }
    }
    rebuildVisibleByRoom[roomName] = count;
    return count;
}

function rebuildEscortLiveLocal(roomName) {
    if (!roomName || typeof Game === 'undefined') return false;
    if (rebuildEscortLiveTick !== Game.time) {
        rebuildEscortLiveTick = Game.time;
        for (const k in rebuildEscortLiveByRoom) delete rebuildEscortLiveByRoom[k];
    }
    if (roomName in rebuildEscortLiveByRoom) return rebuildEscortLiveByRoom[roomName];
    let live = false;
    const room = Game.rooms && Game.rooms[roomName];
    let creeps = null;
    if (room && Array.isArray(room.myCreeps)) {
        creeps = room.myCreeps;
    } else if (Game.creeps) {
        creeps = [];
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (c && c.pos && c.pos.roomName === roomName && c.my) creeps.push(c);
        }
    }
    if (creeps) {
        const rangedType = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c || c.spawning || !c.memory || c.memory.recycling) continue;
            if (c.memory.role !== 'longbow' && c.memory.role !== 'longbowSquad') continue;
            if (c.memory.destination && c.memory.destination !== roomName) continue;
            if (c.memory.operation && c.memory.operation !== 'rebuild') continue;
            if (typeof c.hasActiveBodyparts === 'function' && typeof RANGED_ATTACK !== 'undefined') {
                if (!c.hasActiveBodyparts(RANGED_ATTACK)) continue;
            } else if (Array.isArray(c.body) && c.body.length) {
                let hasRanged = false;
                for (let j = 0; j < c.body.length; j++) {
                    const p = c.body[j];
                    const type = typeof p === 'string' ? p : (p && p.type);
                    const hits = (p && typeof p === 'object') ? p.hits : undefined;
                    if ((hits == null || hits > 0) && type === rangedType) { hasRanged = true; break; }
                }
                if (!hasRanged) continue;
            }
            live = true;
            break;
        }
    }
    rebuildEscortLiveByRoom[roomName] = live;
    return live;
}

function rebuildRoomIsActiveRebuild(roomName) {
    if (!roomName || typeof Memory === 'undefined') return false;
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[roomName];
    if (aux && aux.type === 'rebuild') return true;
    const targets = Memory.targetRooms && Memory.targetRooms[roomName];
    if (targets && targets.type === 'rebuild') return true;
    const room = (typeof Game !== 'undefined' && Game.rooms && Game.rooms[roomName]) || null;
    if (room && room.memory && room.memory.buildersNeeded) return true;
    const mem = Memory.rooms && Memory.rooms[roomName];
    return !!(mem && mem.buildersNeeded);
}

function rebuildNeedsEscort(key) {
    if (typeof Game !== 'undefined') {
        if (rebuildNeedsEscortTick !== Game.time) {
            rebuildNeedsEscortTick = Game.time;
            for (const k in rebuildNeedsEscortByRoom) delete rebuildNeedsEscortByRoom[k];
        }
        if (key in rebuildNeedsEscortByRoom) return rebuildNeedsEscortByRoom[key];
    }
    const intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
    let result = false;
    try { if (rebuildVisibleArmedCount(key) > 0) result = true; } catch (e) { /* ignore */ }
    if (!result) { try { if (rebuildLacksDefense(key)) result = true; } catch (e) { /* ignore */ } }
    if (!result && intel && ((intel.hostilePower || 0) > 0 || (intel.threatLevel || 0) > 0)) result = true;
    if (!result) { try { if (rebuildNeedsGuard(key)) result = true; } catch (e) { /* ignore */ } }
    if (!result && rebuildRoomIsActiveRebuild(key)) result = true;
    if (typeof Game !== 'undefined') rebuildNeedsEscortByRoom[key] = result;
    return result;
}

function queueRebuildEscortsEveryTick() {
    if (typeof Memory === 'undefined') return;
    const seen = Object.create(null);
    const consider = (key, operation) => {
        if (!key || seen[key] || !operation) return;
        if (operation.type !== 'rebuild' && !rebuildRoomIsActiveRebuild(key)) return;
        seen[key] = true;
        if (!rebuildNeedsEscort(key)) return;
        if (rebuildEscortLiveLocal(key)) return;
        const plan = rebuildGuardPlan(key);
        if (!plan || !plan.canWin) return;
        if (plan.waitFor === 1) clearOpQueueRole('longbowSquad', key, 'rebuild');
        else clearOpQueueRole('longbow', key, 'rebuild');
        let priority = operation.priority != null ? operation.priority : 2;
        const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[key] : null;
        if (room && room.spawns && !room.spawns.length) priority = Math.min(priority, 1);
        queueRebuildSquad(key, priority, plan);
    };
    const auxTargets = Memory.auxiliaryTargets || {};
    for (const key in auxTargets) consider(key, auxTargets[key]);
    const targetRooms = Memory.targetRooms || {};
    for (const key in targetRooms) consider(key, targetRooms[key]);
    if (typeof Game !== 'undefined' && Game.rooms) {
        for (const key in Game.rooms) {
            if (seen[key]) continue;
            const room = Game.rooms[key];
            if (!room || !room.memory || !room.memory.buildersNeeded) continue;
            consider(key, {type: 'rebuild'});
        }
    }
}

function rebuildNeedsGuard(roomName) {
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    if (intel && intel.threatLevel) return true;
    let profile;
    try {
        profile = getColonyProfile(roomName);
    } catch (e) {
        profile = null;
    }
    if (!profile) return false;
    if (Number.isFinite(profile.hostileHops) && profile.hostileHops <= 3) return true;
    return (profile.pressure || 0) >= 15;
}

// No owned tower with energy and no safe mode we can pop: support drones have
// nothing between them and an invader (E43S9 lost 9 drones to one invader).
function rebuildLacksDefense(roomName) {
    const room = Game.rooms[roomName];
    if (room && room.controller) {
        const structures = room.structures || [];
        for (let i = 0; i < structures.length; i++) {
            const s = structures[i];
            if (s.structureType === STRUCTURE_TOWER && s.my && s.store
                && s.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST) return false;
        }
        const c = room.controller;
        return !(c.my && (c.safeMode || (c.safeModeAvailable > 0 && !c.safeModeCooldown)));
    }
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    return !(intel && intel.towers);
}

// Guard sized to the invader threat: planRebuildForce when there is a threat
// it can win, otherwise an unboosted duo.
function rebuildGuardPlan(roomName) {
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    let visible = 0;
    try { visible = rebuildVisibleArmedCount(roomName); } catch (e) { visible = 0; }
    if (visible === 1) return {waitFor: 1, canWin: true, boosted: false};
    if (visible === 2) return {waitFor: 2, canWin: true, boosted: false};
    if (visible > 2) {
        const plan = planRebuildForce(roomName);
        if (plan.canWin) return plan;
        return {waitFor: 4, canWin: true, boosted: true};
    }
    // Trivial harasser: one cheap longbow escorts the drones instead of a duo.
    if ((intel && intel.threatLevel || 0) <= 1) return {waitFor: 1, canWin: true, boosted: false};
    if (intel && intel.threatLevel) {
        const plan = planRebuildForce(roomName);
        if (plan.canWin) return plan;
        return plan;
    }
    // No hostile evidence at dispatch time: basic escort is a solo longbow.
    // Missing/stale intel must not delay the first escort behind a duo.
    return {waitFor: 1, canWin: true, boosted: false};
}

const REBUILD_WIN_MARGIN = 1.25;
let rebuildSquadPowerCache = {tick: -1, one: 0};

function estimateLongbowSquadPower() {
    if (rebuildSquadPowerCache.tick === Game.time) return rebuildSquadPowerCache.one;
    let best = null;
    const rooms = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < rooms.length; i++) {
        const room = Game.rooms[rooms[i]];
        if (!room) continue;
        if (!best || room.level > best.level) best = room;
        if (best.level >= (typeof MAX_LEVEL === 'number' ? MAX_LEVEL : 8)) break;
    }
    let one = 0;
    if (best) {
        try {
            const ap = getBodyAbilityPower(best, 'longbowSquad');
            one = (ap.attack || 0) + (ap.effectiveHeal || 0) + ((ap.defense || 0) / 100);
        } catch (e) {
            one = 0;
        }
    }
    rebuildSquadPowerCache = {tick: Game.time, one};
    return one;
}

function planRebuildForce(roomName) {
    const intel = (typeof INTEL !== 'undefined' && INTEL[roomName]) || {};
    const threat = intel.threatLevel || 0;
    const hostile = intel.hostilePower || 0;
    const friendly = intel.friendlyPower || 0;
    const need = Math.max(0, hostile * REBUILD_WIN_MARGIN - friendly);
    const one = estimateLongbowSquadPower();
    const duo = one * 2;
    const quad = one * 4;

    let visible = 0;
    try { visible = rebuildVisibleArmedCount(roomName); } catch (e) { visible = 0; }
    if (visible === 1) return {waitFor: 1, canWin: true, boosted: false};
    if (visible === 2) return {waitFor: 2, canWin: true, boosted: false};
    if (threat <= 2) return {waitFor: 2, canWin: true, boosted: false};

    if (one > 0 && need <= duo) return {waitFor: 2, canWin: true, boosted: true};
    if (one > 0 && need <= quad) return {waitFor: 4, canWin: true, boosted: true};

    let strengthOutclassed = false;
    const owners = intel.hostileOwners;
    if (owners && owners.length && typeof userStrength === 'function') {
        const maxAttacker = userStrength(_.max(owners, (o) => userStrength(o)));
        strengthOutclassed = (maxAttacker >= 7 && MAX_LEVEL < 7) || (maxAttacker > MAX_LEVEL + 1);
    }
    if (!one && !strengthOutclassed) return {waitFor: 4, canWin: true, boosted: true};
    return {waitFor: 4, canWin: false, boosted: true};
}

function logRebuildHold(operation, message) {
    if (operation.secureLogged && operation.secureLogged + 100 > Game.time) return;
    operation.secureLogged = Game.time;
    log.a(message, 'HIGH COMMAND: ');
}

function queueRebuildSquad(key, priority, plan) {
    if (plan.waitFor === 1) {
        queueCreepIfNeeded({
            role: 'longbow',
            priority,
            numberNeeded: 1,
            destination: key,
            closestRoom: true,
            operation: 'rebuild'
        });
        return;
    }
    const misc = {waitFor: plan.waitFor};
    if (plan.boosted) misc.boosts = [RANGED_ATTACK, HEAL, MOVE];
    queueCreepIfNeeded({
        role: 'longbowSquad',
        priority,
        numberNeeded: plan.waitFor,
        destination: key,
        closestRoom: true,
        operation: 'rebuild',
        misc
    });
}

function queueRebuildDrones(key, rebuildPriority) {
    queueCreepIfNeeded({
        role: 'drone', priority: rebuildPriority + getCreepCount(undefined, 'drone', key),
        numberNeeded: 6, destination: key, misc: {boosts: [WORK]}, closestRoom: true
    });
}

function pruneHarassQueue(keep) {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES || !CREEP_QUEUES.global) return;
    const cache = CREEP_QUEUES.global;
    const keepSet = Object.create(null);
    for (let i = 0; i < keep.length; i++) keepSet[keep[i]] = true;
    for (const key in cache) {
        const entry = cache[key];
        if (!entry || entry.operation !== 'harass') continue;
        if (!keepSet[entry.assignment]) delete cache[key];
    }
}

function queueHarassmentCreeps() {
    // Harassment is independent of OFFENSIVE_OPERATIONS so live shards can raid
    // remotes without opening room sieges.
    if (!HARASSMENT_OPERATIONS || !state.ALLOW_NEW_OPS) return;
    try {
        if (!require('module.energyGovernor').discretionarySpendAllowed()) return;
    } catch (e) {
        return;
    }

    const readiness = state.EMPIRE_READINESS || getEmpireReadiness();
    if (!readiness.canLaunchOps || readiness.empireCritical) return;

    const threatCount = (THREATS && THREATS.length) || 0;
    const warCount = (global.WAR_TARGETS && WAR_TARGETS.length) || 0;
    const campaignOn = !!(Memory._campaign && Memory._campaign.user);
    if (!threatCount && !warCount && !campaignOn) return;

    const zones = partitionHarassZones();
    let poolSize = 0;
    for (const owner in zones) poolSize += zones[owner].length;
    if (!poolSize) return;

    const ratio = typeof HARASSMENT_BUDGET_RATIO === 'number' ? HARASSMENT_BUDGET_RATIO : 0.15;
    const hardCap = typeof HARASSMENT_MAX === 'number' ? HARASSMENT_MAX : 3;
    const budget = harassmentBudget(
        readiness.combatReady, threatCount, warCount, campaignOn, poolSize, ratio, hardCap
    );
    const live = tallyLiveHarassers();
    const plan = planHarassAssignments(zones, budget, live.counts, live.total);
    const keep = [];
    for (let i = 0; i < plan.length; i++) keep.push(harassAssignment(plan[i].owner));
    pruneHarassQueue(keep);
    for (let i = 0; i < plan.length; i++) {
        const slot = plan[i];
        queueCreepIfNeeded({
            role: 'longbow',
            global: true,
            priority: PRIORITIES.secondary,
            numberNeeded: slot.count,
            operation: 'harass',
            assignment: harassAssignment(slot.owner),
            other: {harassOwner: slot.owner},
        });
    }
}

function nearestOwnedLinear(roomName) {
    if (!roomName || typeof MY_ROOMS === 'undefined' || !MY_ROOMS || !MY_ROOMS.length) return 99;
    if (typeof Game === 'undefined' || !Game.map || !Game.map.getRoomLinearDistance) return 99;
    let best = 99;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const dist = Game.map.getRoomLinearDistance(MY_ROOMS[i], roomName);
        if (dist < best) best = dist;
    }
    return best;
}

function intelArmed(intel) {
    if (!intel || !intel.armedHostile || typeof Game === 'undefined') return false;
    const life = typeof CREEP_LIFE_TIME !== 'undefined' ? CREEP_LIFE_TIME : 1500;
    return intel.armedHostile + life > Game.time;
}

function dispatchOpts(roomName, manual, linear) {
    const intel = typeof INTEL !== 'undefined' && INTEL ? INTEL[roomName] : null;
    const mine = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.indexOf(roomName) !== -1)
        || (intel && typeof MY_USERNAME !== 'undefined' && intel.owner === MY_USERNAME);
    const sk = (intel && intel.sk)
        || (typeof isSourceKeeperRoomName === 'function' && isSourceKeeperRoomName(roomName))
        || (typeof isSectorCenterRoomName === 'function' && isSectorCenterRoomName(roomName));
    return {
        manual: !!manual,
        mine: !!mine,
        sk: !!sk,
        towers: !!(intel && intel.towers),
        armed: intelArmed(intel),
        friendly: !!(intel && intel.owner && typeof FRIENDLIES !== 'undefined'
            && FRIENDLIES.indexOf(intel.owner) !== -1
            && (typeof MY_USERNAME === 'undefined' || intel.owner !== MY_USERNAME)),
        myReservation: !!(intel && typeof MY_USERNAME !== 'undefined' && intel.reservation === MY_USERNAME),
        linear: linear,
    };
}

function robberyWanted(roomName, manual) {
    const intel = typeof INTEL !== 'undefined' && INTEL ? INTEL[roomName] : null;
    const linear = manual ? 0 : nearestOwnedLinear(roomName);
    return lootValue.shouldDispatchLoot(intel, dispatchOpts(roomName, manual, linear));
}

function queueIntelLootHaulers() {
    if (typeof INTEL === 'undefined' || !INTEL) return;
    const found = [];
    for (const roomName in INTEL) {
        const intel = INTEL[roomName];
        if (!intel || !intel.loot) continue;
        const aux = typeof Memory !== 'undefined' && Memory.auxiliaryTargets && Memory.auxiliaryTargets[roomName];
        if (aux && aux.type === 'robbery') continue;
        const linear = nearestOwnedLinear(roomName);
        if (!lootValue.shouldDispatchLoot(intel, dispatchOpts(roomName, false, linear))) continue;
        found.push({roomName, linear});
    }
    if (!found.length) return;
    found.sort((a, b) => a.linear - b.linear);
    const cap = found.length < 3 ? found.length : 3;
    for (let i = 0; i < cap; i++) {
        queueCreepIfNeeded({
            role: 'remoteHauler',
            priority: typeof PRIORITIES !== 'undefined' ? PRIORITIES.secondary : 5,
            numberNeeded: 1,
            destination: found[i].roomName,
            closestRoom: true,
            operation: 'robbery',
        });
    }
}

function clearStaleRobberyQueues() {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return;
    const seen = Object.create(null);
    for (const bucketName in CREEP_QUEUES) {
        const cache = CREEP_QUEUES[bucketName];
        if (!cache) continue;
        for (const key in cache) {
            const entry = cache[key];
            if (!entry || entry.role !== 'remoteHauler' || entry.operation !== 'robbery') continue;
            if (!entry.destination || seen[entry.destination]) continue;
            seen[entry.destination] = 1;
            const aux = typeof Memory !== 'undefined' && Memory.auxiliaryTargets && Memory.auxiliaryTargets[entry.destination];
            const manual = !!(aux && aux.type === 'robbery');
            if (!robberyWanted(entry.destination, manual)) {
                clearOpQueueRole('remoteHauler', entry.destination, 'robbery');
            }
        }
    }
}

function globalCreepQueue() {
    // Young rooms have no terminal, so the funnel cannot feed them. This
    // stays on during the post-reset window: a fresh claim is the room
    // that needs the parent.
    try {
        require('module.preTerminal').queueSponsorship();
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) log.e('preTerminal: ' + (e && e.message || e));
    }

    if (global.isPostResetDangerWindow && global.isPostResetDangerWindow()) return;

    pruneQueueCache();
    pruneEmptyOperations();

    const signature = buildOperationsSignature();
    const fullScan = signature !== spawnState.lastGlobalOpSignature || Game.time % spawnState.GLOBAL_QUEUE_FULL_SCAN_INTERVAL === 0;
    spawnState.lastGlobalOpSignature = signature;
    if (!fullScan) {
        // Escort dispatch must not wait for the full-scan interval: a
        // harasser appearing between scans used to leave rebuild drones
        // uncovered until the next scan (and, with stale intel, not even
        // then). This is a cheap cached check over rebuild rooms only.
        try { queueRebuildEscortsEveryTick(); } catch (e) { /* full scan will retry */ }
        return;
    }

    queueHarassmentCreeps();

    const operations = {...Memory.targetRooms, ...Memory.auxiliaryTargets};

    if (_.isEmpty(operations)) {
        queueIntelLootHaulers();
        clearStaleRobberyQueues();
        resolvePendingAssignments(true);
        return;
    }

    const checkSustainability = require('module.highCommand').operationSustainability;

    for (let key in operations) {
        const operation = operations[key];
        if (!operation) continue;

        const opRoom = Game.rooms[key];
        if (opRoom && spawnState.MILITARY_SUSTAIN_OPS.has(operation.type)) {
            checkSustainability(opRoom, key);
            if (!Memory.targetRooms[key] && !Memory.auxiliaryTargets[key]) continue;
        }

        const opLevel = operation.level != null ? operation.level : 1;
        let priority = INTEL[key] ? getPriority(key) : PRIORITIES.secondary;
        if (Memory.auxiliaryTargets[key] && operation.priority != null) {
            priority = Math.min(priority, operation.priority);
        }
        operation.priority = priority;

        if (operation.builders) {
            queueCreepIfNeeded({
                role: 'drone', priority: PRIORITIES.drone + 1, numberNeeded: 6, destination: key, closestRoom: true
            });
        }

        const intel = INTEL[key];
        // Highway banks are stamped on light intel (observer 1-tick vision).
        // Heavy `cached` often never lands (1 slot/tick, owned rooms first),
        // which used to queue a scout forever and skip the mining team.
        const powerVisible = operation.type === 'power' && intel && intel.power > Game.time;
        if (operation.type !== 'rebuild' && (!intel || (intel.cached == null && !powerVisible))) {
            queueCreepIfNeeded({
                role: 'scout',
                priority: PRIORITIES.high,
                numberNeeded: 1,
                destination: key,
                closestRoom: true
            });
            continue;
        }

        switch (operation.type) {
            case 'scout':
                queueCreepIfNeeded({
                    role: 'scout',
                    priority: PRIORITIES.high,
                    numberNeeded: 1,
                    destination: key,
                    closestRoom: true
                });
                break;
            case 'claim':
                queueCreepIfNeeded({
                    role: 'claimer', priority, numberNeeded: 1, destination: key,
                    closestRoom: true, operation: 'claim'
                });
                // Walk with the claimer so the spawn starts when ownership lands.
                // Rebuild still asks for 6 and counts these (no operation key).
                queueCreepIfNeeded({
                    role: 'drone',
                    priority: priority + 0.5,
                    numberNeeded: ExpansionControl.CLAIM_PIONEER_COUNT,
                    destination: key,
                    closestRoom: true,
                    misc: {boosts: [WORK]},
                });
                break;
            case 'rebuild': {
                const rebuildRoom = Game.rooms[key];
                let rebuildPriority = 2;
                if (rebuildRoom) {
                    const hasSpawn = rebuildRoom.spawns.length > 0;
                    if (!hasSpawn) rebuildPriority = 1;
                    else if (rebuildRoom.storage && rebuildRoom.terminal) rebuildPriority = PRIORITIES.drone;
                    else rebuildPriority = 3;
                }
                const safe = rebuildIsSafe(key);
                if (safe) {
                    if (operation.cannotHold) delete operation.cannotHold;
                    clearOpQueueRole('longbowSquad', key, 'rebuild');
                    clearOpQueueRole('longbow', key, 'rebuild');
                    queueRebuildDrones(key, rebuildPriority);
                    if (operation.waitFor) delete operation.waitFor;
                    if (rebuildNeedsEscort(key) && !rebuildEscortLiveLocal(key)) {
                        // With or ahead of the drones: never a worse priority than theirs.
                        // rebuildNeedsEscort falls back to active-rebuild state, so
                        // missing/stale intel cannot suppress the basic escort.
                        queueRebuildSquad(key, Math.min(priority + 1, rebuildPriority), rebuildGuardPlan(key));
                    }
                } else {
                    clearOpQueueRole('drone', key);
                    const plan = rebuildGuardPlan(key);
                    if (plan.canWin) {
                        if (operation.cannotHold) delete operation.cannotHold;
                        operation.waitFor = plan.waitFor;
                        clearOpQueueRole('longbowSquad', key, 'rebuild');
                        clearOpQueueRole('longbow', key, 'rebuild');
                        queueRebuildSquad(key, priority, plan);
                        logRebuildHold(operation,
                            `Rebuild in ${roomLink(key)} held — sending ${plan.waitFor === 4 ? 'quad' : 'duo'} to secure.`);
                    } else {
                        clearOpQueueRole('longbowSquad', key, 'rebuild');
                        clearOpQueueRole('longbow', key, 'rebuild');
                        if (operation.waitFor) delete operation.waitFor;
                        if (!operation.cannotHold) operation.cannotHold = Game.time;
                        logRebuildHold(operation,
                            `Rebuild in ${roomLink(key)} cannot be secured by a duo/quad.`);
                        if (!rebuildRoom) {
                            queueCreepIfNeeded({
                                role: 'scout',
                                priority: PRIORITIES.high,
                                numberNeeded: 1,
                                destination: key,
                                closestRoom: true
                            });
                        }
                    }
                }
                break;
            }
            case 'commodity':
                queueCreepIfNeeded({
                    role: 'commodityMiner', priority,
                    numberNeeded: commodityMinerCount(nearestOwnedLinear(key)),
                    destination: key,
                    misc: {boosts: [WORK]}, closestRoom: true
                });
                break;
            case 'mineral':
                queueCreepIfNeeded({
                    role: 'commodityMiner', priority, numberNeeded: commodityMinerCount(nearestOwnedLinear(key)), destination: key,
                    misc: {boosts: [WORK]}, closestRoom: true
                });
                break;
            case 'power':
                queuePowerOperation(operation, key, priority);
                break;
            case 'reactor':
                if (operation.claim) {
                    queueCreepIfNeeded({
                        role: 'reactorClaimer', priority, numberNeeded: 1, destination: key,
                        closestRoom: true, operation: 'reactor'
                    });
                } else {
                    clearOpQueueRole('reactorClaimer', key, 'reactor');
                }
                if (operation.haulers) {
                    queueCreepIfNeeded({
                        role: 'thoriumHauler',
                        priority: operation.priority != null ? operation.priority : priority,
                        numberNeeded: operation.haulers,
                        destination: key,
                        closestRoom: true,
                        operation: 'reactor'
                    });
                } else {
                    clearOpQueueRole('thoriumHauler', key, 'reactor');
                }
                if (operation.guards > 1) {
                    clearOpQueueRole('longbow', key, 'reactor');
                    queueCreepIfNeeded({
                        role: 'longbowSquad',
                        priority: operation.priority != null ? operation.priority : priority,
                        numberNeeded: 2,
                        destination: key,
                        closestRoom: true,
                        operation: 'reactor',
                        misc: {waitFor: 2}
                    });
                } else if (operation.guards) {
                    clearOpQueueRole('longbowSquad', key, 'reactor');
                    queueCreepIfNeeded({
                        role: 'longbow',
                        priority: operation.priority != null ? operation.priority : priority,
                        numberNeeded: 1,
                        destination: key,
                        closestRoom: true,
                        operation: 'reactor'
                    });
                }
                break;
            case 'remoteDenial':
                queueRemotePressure(key, priority);
                break;
            case 'roomDenial':
                if (isNukeHold(operation)) {
                    operation.boosts = undefined;
                    operation.optionalBoosts = undefined;
                    clearRoomDenialCombatQueue(key);
                    if (!Game.rooms[key]) {
                        queueCreepIfNeeded({
                            role: 'scout',
                            priority: PRIORITIES.high,
                            numberNeeded: 1,
                            destination: key,
                            closestRoom: true
                        });
                    }
                    break;
                }
                const rdIntel = INTEL[key];
                const rdTowers = rdIntel && rdIntel.towers || 0;
                const rdWaves = operation.waves || 0;
                const rdLimit = operation.waveLimit || 12;
                if (rdWaves >= rdLimit) {
                    operation.boosts = undefined;
                    operation.optionalBoosts = undefined;
                    clearRoomDenialCombatQueue(key);
                    if (!Game.rooms[key]) {
                        queueCreepIfNeeded({
                            role: 'scout',
                            priority: PRIORITIES.high,
                            numberNeeded: 1,
                            destination: key,
                            closestRoom: true
                        });
                    }
                    break;
                }
                if (rdTowers) {
                    // Minimal boost tier from the tower/heal model. Unboosted
                    // when plain heal out-sustains the towers.
                    assignBoostTier(operation, rdIntel, key);
                    const unboosted = operation.boostTier === 'none';
                    const siegeDamage = modeledDump(key, closeTowerDump(rdIntel) || rdTowers * 600);
                    // Solos need a recent dest look with no armed hostiles. Missing
                    // that used to keep sending boosted singles into unseen defenders.
                    const destSeen = rdIntel.lastObservation
                        && Game.time - rdIntel.lastObservation < CREEP_LIFE_TIME;
                    const defenders = !!(rdIntel.activeDefenders
                        || (rdIntel.armedHostile && Game.time - rdIntel.armedHostile < CREEP_LIFE_TIME));
                    const esc = liveEscalation(operation, key);
                    // A 1.1x combat gap drops the solo. The tower baseline still
                    // picks duo vs quad; escalation only promotes a duo.
                    let useSolo = siegeDamage <= 960 && destSeen && !defenders && rdWaves < 2;
                    if (esc >= 1) useSolo = false;
                    if (useSolo && rdIntel.owner) {
                        try {
                            if (require('playerIntel').knownBooster(rdIntel.owner)) useSolo = false;
                        } catch (e) { /* solo stays */
                        }
                    }
                    const labBoosts = unboosted ? [] : siegeLabBoosts();
                    const gateOn = militaryBudget.blocked();
                    const rdForming = militaryBudget.opCounts(key, 'roomDenial').forming;
                    const holdFresh = militaryBudget.holdFreshWave(gateOn, rdForming);
                    // RCL7 has no observers. A scout in dest is how we see
                    // ramparts on the landing tiles before/during the 2×2 hop.
                    if (!Game.rooms[key]) {
                        queueCreepIfNeeded({
                            role: 'scout',
                            priority: PRIORITIES.high,
                            numberNeeded: 1,
                            destination: key,
                            closestRoom: true
                        });
                    }
                    const launch = siegeLaunchPlan(operation, key);
                    const noteQueue = (reason) => {
                        try { require('siegeReserve').stampQueueWhy(key, reason); } catch (e) { /* stamp optional */ }
                    };
                    if (launch !== 't3') {
                        noteQueue('launch=' + launch + ' towers=' + rdTowers
                            + ' defenders=' + (defenders ? 1 : 0));
                        operation.holdSafe = 1;
                        if (launch === 'wait' && rdIntel.safemode > Game.time) operation.t3At = rdIntel.safemode;
                        clearRoomDenialCombatQueue(key);
                        if (launch === 'poke') {
                            queueCreepIfNeeded({
                                role: 'longbow',
                                priority,
                                numberNeeded: 1,
                                destination: key,
                                closestRoom: true,
                                operation: 'roomDenial',
                                misc: {poke: 1}
                            });
                        }
                    } else if (holdFresh) {
                        noteQueue('cpu-gate holdFresh defenders=' + (defenders ? 1 : 0));
                        try {
                            if (typeof Memory !== 'undefined') {
                                if (!Memory._spawnWhy) Memory._spawnWhy = {};
                                Memory._spawnWhy[key] = 'cpu-gate holdFresh';
                            }
                        } catch (e) { /* stamp optional */ }
                        operation.holdSafe = undefined;
                        operation.t3At = undefined;
                        clearRoomDenialCombatQueue(key);
                        militaryBudget.noteWave('roomDenial', key, {mode: 'held', reason: 'squadCap'});
                    } else if (useSolo) {
                        operation.holdSafe = undefined;
                        clearOpQueueRole('longbowSquad', key, 'roomDenial');
                        clearOpQueueRole('siegeDuo', key, 'roomDenial');
                        clearOpQueueRole('longbow', key, 'remoteDenial');
                        militaryBudget.noteWave('roomDenial', key, {mode: 'solo', waitFor: 1});
                        if (siegeWaveReady(key, 'roomDenial', 'ranged', 1)) {
                            queueCreepIfNeeded({
                                role: 'longbow',
                                priority,
                                numberNeeded: 1,
                                destination: key,
                                closestRoom: true,
                                operation: 'roomDenial',
                                misc: {boosts: labBoosts}
                            });
                        }
                    } else {
                        operation.holdSafe = undefined;
                        clearOpQueueRole('longbow', key, 'roomDenial');
                        const close = closeLoadout(defenders);
                        if (close !== 'ranged') {
                            if (close === 'melee' && operation.optionalBoosts && !operation.optionalBoosts.includes(ATTACK)) operation.optionalBoosts.push(ATTACK);
                            const closeBase = (rdTowers >= 3 || siegeDamage >= 1800) ? 4 : 2;
                            let closeWait = militaryBudget.cappedWait(closeBase, escalatedWaitFor(closeBase, esc), gateOn);
                            try {
                                closeWait = require('playerIntel').sizedWait(rdIntel.owner, closeWait, gateOn);
                            } catch (e) { /* keep the budget size */
                            }
                            clearOpQueueRole('siegeDuo', key, 'roomDenial');
                            clearOpQueueRole('longbowSquad', key, 'roomDenial');
                            militaryBudget.noteWave('roomDenial', key, {mode: close, waitFor: closeWait});
                            if (siegeWaveReady(key, 'roomDenial', close, closeWait)) {
                                queueSiegeClose(key, priority, closeWait, 'roomDenial', close, unboosted);
                            }
                        } else {
                            clearOpQueueRole('siegeDuo', key, 'roomDenial');
                            const rangedBase = (rdWaves >= 2 || siegeDamage > 960) ? 4 : 2;
                            let waitFor = militaryBudget.cappedWait(rangedBase, escalatedWaitFor(rangedBase, esc), gateOn);
                            try {
                                waitFor = require('playerIntel').sizedWait(rdIntel.owner, waitFor, gateOn);
                            } catch (e) { /* keep the budget size */
                            }
                            if (gateOn && waitFor < 4) clearOpQueueRole('longbowSquad', key, 'roomDenial');
                            militaryBudget.noteWave('roomDenial', key, {mode: 'ranged', waitFor: waitFor});
                            if (siegeWaveReady(key, 'roomDenial', 'ranged', waitFor)) {
                                queueCreepIfNeeded({
                                    role: 'longbowSquad', priority, numberNeeded: waitFor, destination: key,
                                    misc: {waitFor: waitFor, boosts: labBoosts},
                                    closestRoom: true,
                                    operation: 'roomDenial'
                                });
                            } else {
                                // Defenders pick ranged. XKHO2 that is not in
                                // this room used to hold the queue while only
                                // a scout left. Fall back to the chain we can
                                // boost (dismantle or melee).
                                const alt = closeLoadout(false);
                                if (alt !== 'ranged') {
                                    const altBase = (rdTowers >= 3 || siegeDamage >= 1800) ? 4 : 2;
                                    let altWait = militaryBudget.cappedWait(altBase, escalatedWaitFor(altBase, esc), gateOn);
                                    try {
                                        altWait = require('playerIntel').sizedWait(rdIntel.owner, altWait, gateOn);
                                    } catch (e) { /* keep the budget size */
                                    }
                                    if (siegeWaveReady(key, 'roomDenial', alt, altWait)) {
                                        queueSiegeClose(key, priority, altWait, 'roomDenial', alt, unboosted);
                                    }
                                }
                            }
                        }
                        queueSiegeRemotePressure(key, priority);
                    }
                } else {
                    try {
                        require('siegeReserve').stampQueueWhy(key, 'no-towers defenders='
                            + ((rdIntel && (rdIntel.activeDefenders || rdIntel.armedHostile)) ? 1 : 0));
                    } catch (e) { /* stamp optional */ }
                    // Intel says no towers. Do not send a naked longbow into a
                    // possible bunker — scout until vision converts to guard.
                    operation.boosts = undefined;
                    operation.optionalBoosts = undefined;
                    clearRoomDenialCombatQueue(key);
                    queueCreepIfNeeded({
                        role: 'scout',
                        priority: PRIORITIES.high,
                        numberNeeded: 1,
                        destination: key,
                        closestRoom: true
                    });
                }
                if (operation.claimAttacker) {
                    queueCreepIfNeeded({
                        role: 'claimAttacker',
                        priority,
                        numberNeeded: 1,
                        destination: key,
                        closestRoom: true,
                        operation: 'roomDenial'
                    });
                }
                if (operation.cleaner) {
                    queueCreepIfNeeded({
                        role: 'cleaner',
                        priority,
                        numberNeeded: 2,
                        destination: key,
                        closestRoom: true,
                        operation: 'roomDenial'
                    });
                }
                break;
            case 'claimClear':
                queueCreepIfNeeded({
                    role: 'claimer',
                    priority,
                    numberNeeded: 1,
                    destination: key,
                    closestRoom: true,
                    operation: 'claimClear'
                });
                break;
            case 'guard':
                clearOpQueueRole('longbow', key, 'roomDenial');
                clearOpQueueRole('longbowSquad', key, 'roomDenial');
                clearOpQueueRole('siegeDuo', key, 'roomDenial');
                clearOpQueueRole('longbow', key, 'remoteDenial');
                clearOpQueueRole('longbowSquad', key, 'remoteDenial');
                if (opLevel <= 1) {
                    queueCreepIfNeeded({
                        role: 'longbow',
                        priority,
                        numberNeeded: 1,
                        destination: key,
                        closestRoom: true,
                        operation: 'guard'
                    });
                } else if (opLevel > 1) {
                    operation.boosts = [HEAL];
                    operation.optionalBoosts = SIEGE_OPTIONAL_BOOSTS.slice();
                    queueCreepIfNeeded({
                        role: 'longbowSquad', priority, numberNeeded: 2, destination: key,
                        misc: {waitFor: 2, boosts: [RANGED_ATTACK, HEAL, MOVE]}, closestRoom: true, operation: 'guard'
                    });
                }
                if (operation.claimAttacker) {
                    queueCreepIfNeeded({
                        role: 'claimAttacker',
                        priority,
                        numberNeeded: 1,
                        destination: key,
                        closestRoom: true,
                        operation: 'guard'
                    });
                }
                break;
            case 'stronghold': {
                assignBoostTier(operation, intel, key);
                const shUnboosted = operation.boostTier === 'none';
                const shBoosts = shUnboosted ? [] : siegeLabBoosts();
                const shTowers = (intel && intel.towers) || 0;
                const shDamage = modeledDump(key, closeTowerDump(intel) || shTowers * 600);
                // Auto-open is 1–3 towers at RCL 8 T3. A duo tanks 1800 dump
                // (3×600); only 4+ or operated 3-tower dumps need a quad.
                // Core level caps that: an L2 stays a duo and does not promote.
                const shEsc = liveEscalation(operation, key);
                const shLevel = intel && typeof intel.invaderCoreLevel === 'number' ? intel.invaderCoreLevel : null;
                const shPlan = offensiveGate.coreSquadPlan(shLevel, shTowers, shDamage, shEsc);
                offensiveGate.applyCoreWaveLimit(operation, shPlan);
                const shCounts = militaryBudget.opCounts(key, 'stronghold');
                const shDecision = militaryBudget.strongholdDecision({
                    base: shPlan.base,
                    escalated: shPlan.escalate ? escalatedWaitFor(shPlan.base, shEsc) : shPlan.base,
                    gated: militaryBudget.blocked(),
                    forming: shCounts.forming,
                    committed: shCounts.committed,
                    waves: operation.waves || 0,
                    waveLimit: operation.waveLimit || shPlan.waveLimit,
                });
                let shWait = shDecision.waitFor;
                militaryBudget.noteWave('stronghold', key, {queue: shDecision.queue, waitFor: shWait, reason: shDecision.reason});
                try {
                    shWait = require('playerIntel').sizedWait(intel && intel.owner, shWait, militaryBudget.blocked());
                } catch (e) { /* keep the budget size */
                }
                const shLaunch = siegeLaunchPlan(operation, key);
                if (!shDecision.queue || shLaunch === 'wait') {
                    clearOpQueueRole('longbowSquad', key, 'stronghold');
                } else {
                    if (shWait < 4) clearOpQueueRole('longbowSquad', key, 'stronghold');
                    const shLoad = closeLoadout(!!(intel && intel.activeDefenders));
                    const shQueue = shLoad === 'ranged' ? 'ranged' : shLoad;
                    if (siegeWaveReady(key, 'stronghold', shQueue, shWait)) {
                        if (shLoad === 'ranged') {
                            queueCreepIfNeeded({
                                role: 'longbowSquad',
                                priority,
                                numberNeeded: shWait,
                                destination: key,
                                closestRoom: true,
                                operation: 'stronghold',
                                misc: {waitFor: shWait, boosts: shBoosts}
                            });
                        } else {
                            queueSiegeClose(key, priority, shWait, 'stronghold', shLoad, shUnboosted);
                        }
                    }
                }
                if (operation.loot) queueCreepIfNeeded({
                    role: 'remoteHauler',
                    priority,
                    numberNeeded: 2,
                    destination: key,
                    closestRoom: true,
                    operation: 'roomDenial'
                });
                break;
            }
            case 'robbery':
                if (robberyWanted(key, true)) {
                    queueCreepIfNeeded({
                        role: 'remoteHauler',
                        priority,
                        numberNeeded: 2,
                        destination: key,
                        closestRoom: true,
                        operation: 'robbery',
                    });
                } else {
                    clearOpQueueRole('remoteHauler', key, 'robbery');
                }
                break;
        }
    }

    queueIntelLootHaulers();
    clearStaleRobberyQueues();

    resolvePendingAssignments(true);
}

const POWER_HEALERS_PER_ATTACKER = 2;
const POWER_HAULER_CARRY = 1250;

function powerHaulerCount(operation, key) {
    if (operation.haulers) return operation.haulers;
    const amount = operation.powerAmount || (INTEL[key] && INTEL[key].powerAmount) || 0;
    return Math.max(1, Math.ceil(amount / POWER_HAULER_CARRY));
}

function powerHitsLeft(operation, key) {
    const room = Game.rooms[key];
    if (room) {
        const bank = room.impassibleStructures.find(s => s.structureType === STRUCTURE_POWER_BANK);
        if (!bank) return 0;
        return bank.hits;
    }
    const intel = INTEL[key];
    if (intel && intel.powerHits != null) return intel.powerHits;
    return typeof POWER_BANK_HITS !== 'undefined' ? POWER_BANK_HITS : 2000000;
}

function powerLiveDps(key, operation) {
    const room = Game.rooms[key];
    let dps = 0;
    if (room) {
        const creeps = room.myCreeps || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c.memory || c.memory.role !== 'powerAttacker') continue;
            dps += abilityPower(c.body).meleeAttack || 0;
        }
    }
    if (!dps) dps = (operation.attackers || operation.space || 1) * 25 * ATTACK_POWER;
    return dps;
}

function powerHaulersDue(operation, key) {
    if (operation.complete) return true;
    const hits = powerHitsLeft(operation, key);
    if (!hits) return true;
    const dist = findClosestOwnedRoom(key, true) || 8;
    const eta = dist * 50 + 200;
    return haulersDue(hits, powerLiveDps(key, operation), eta);
}

function queuePowerOperation(operation, key, priority) {
    const hits = powerHitsLeft(operation, key);
    if (!operation.complete && hits > 80000) {
        const attackers = Math.max(1, operation.attackers || operation.space || 1);
        queueCreepIfNeeded({
            role: 'powerHealer',
            priority,
            numberNeeded: attackers * POWER_HEALERS_PER_ATTACKER,
            destination: key,
            misc: {boosts: [HEAL]},
            closestRoom: true,
            operation: 'power'
        });
        queueCreepIfNeeded({
            role: 'powerAttacker',
            priority: priority - 1,
            numberNeeded: attackers,
            destination: key,
            misc: {boosts: [ATTACK]},
            closestRoom: true,
            operation: 'power'
        });
    }
    if (powerHaulersDue(operation, key)) {
        queueCreepIfNeeded({
            role: 'powerHauler',
            priority,
            numberNeeded: powerHaulerCount(operation, key),
            destination: key,
            closestRoom: true,
            operation: 'power'
        });
    }
}

module.exports = {globalCreepQueue};
