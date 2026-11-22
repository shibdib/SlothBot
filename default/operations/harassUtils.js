/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Threat-remote pool and per-owner harassment zones.
 * Zones are rebuilt at most once per tick from the intel index.
 * A room that just threw an attacker out is cooled for that owner only.
 */

const HARASS_COOLDOWN_TICKS = 250;

function isThreatUser(user) {
    if (global.isHarassOwner) return global.isHarassOwner(user);
    if (!user || FRIENDLIES.includes(user) || NO_DIRECT_ATTACKS.includes(user)) return false;
    if (THREATS && THREATS.includes(user)) return true;
    const war = global.WAR_TARGETS;
    if (war) {
        for (let i = 0; i < war.length; i++) {
            if (war[i] && war[i].user === user) return true;
        }
    }
    const camp = typeof Memory !== 'undefined' && Memory && Memory._campaign;
    if (camp && camp.user === user) return true;
    return false;
}

function exitsOf(roomName) {
    if (!roomName) return null;
    if (global.roomExits) return global.roomExits(roomName);
    if (typeof Game !== 'undefined' && Game.map && Game.map.describeExits) {
        return Game.map.describeExits(roomName) || null;
    }
    return null;
}

function exitCount(roomName) {
    const exits = exitsOf(roomName);
    if (!exits) return 0;
    let n = 0;
    for (const dir in exits) n++;
    return n;
}

function intelOf(roomName) {
    if (!roomName || typeof INTEL === 'undefined' || !INTEL) return null;
    return INTEL[roomName] || null;
}

function nowTick(now) {
    if (now != null) return now;
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

function listHas(list, roomName) {
    return !!(roomName && Array.isArray(list) && list.indexOf(roomName) !== -1);
}

function isManuallyAvoidedRoom(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory) return false;
    if (listHas(Memory.avoidRemotes, roomName)) return true;
    if (listHas(Memory.avoidRooms, roomName)) return true;
    return false;
}

function adjacentThreatOwned(roomName) {
    const exits = exitsOf(roomName);
    if (!exits) return false;
    const ct = nowTick();
    for (const dir in exits) {
        const intel = intelOf(exits[dir]);
        if (!intel || !isThreatUser(intel.owner)) continue;
        if (intel.safemode && intel.safemode > ct) continue;
        return true;
    }
    return false;
}

function isValidHarassRemote(roomName, visited = []) {
    if (visited.indexOf(roomName) !== -1) return false;
    const intel = intelOf(roomName);
    if (!intel) return false;
    if (intel.owner) return false;
    if (intel.towers) return false;
    if (intel.safemode && intel.safemode > nowTick()) return false;
    if (exitCount(roomName) <= 1) return false;
    return adjacentThreatOwned(roomName);
}

function collectThreatRemotes(visited = []) {
    const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
    if (idx && idx.harassRemotes) {
        const remotes = [];
        for (const rName of idx.harassRemotes) {
            if (visited.indexOf(rName) === -1) remotes.push(rName);
        }
        return remotes;
    }

    const remotes = [];
    if (typeof INTEL === 'undefined' || !INTEL) return remotes;
    for (const rName in INTEL) {
        if (isValidHarassRemote(rName, visited)) remotes.push(rName);
    }
    return remotes;
}

// Campaign, then an active war, then the standing threat list.
function ownerRank(user) {
    const camp = typeof Memory !== 'undefined' && Memory && Memory._campaign;
    if (camp && camp.user === user) return 0;
    const war = global.WAR_TARGETS;
    if (war) {
        for (let i = 0; i < war.length; i++) {
            if (war[i] && war[i].user === user) return 1;
        }
    }
    return 2;
}

function remoteStructurallyOk(roomName) {
    const intel = intelOf(roomName);
    if (!intel || intel.owner || intel.towers) return false;
    if (!intel.sources || intel.isHighway || intel.sk) return false;
    if (isManuallyAvoidedRoom(roomName)) return false;
    if (intel.safemode && intel.safemode > nowTick()) return false;
    if (exitCount(roomName) <= 1) return false;
    return true;
}

function addBorder(borders, roomName, user) {
    if (!user) return;
    let list = borders[roomName];
    if (!list) borders[roomName] = list = [];
    if (list.indexOf(user) === -1) list.push(user);
}

function ownersTouching(roomName, ct) {
    const exits = exitsOf(roomName);
    const owners = [];
    if (!exits) return owners;
    for (const dir in exits) {
        const intel = intelOf(exits[dir]);
        if (!intel || !isThreatUser(intel.owner)) continue;
        if (intel.safemode && intel.safemode > ct) continue;
        if (owners.indexOf(intel.owner) === -1) owners.push(intel.owner);
    }
    return owners;
}

function pushZoneRoom(zones, owner, roomName) {
    const list = zones[owner] || (zones[owner] = []);
    if (list.indexOf(roomName) === -1) list.push(roomName);
}

// One remote belongs to one owner. Campaign and war beat a plain threat.
// A tie goes to whoever already holds fewer remotes, then the name.
function assignZones(borders) {
    const zones = Object.create(null);
    const singles = [];
    const multis = [];
    for (const roomName in borders) {
        const owners = borders[roomName];
        if (!owners || !owners.length) continue;
        if (owners.length === 1) singles.push(roomName);
        else multis.push(roomName);
    }
    for (let i = 0; i < singles.length; i++) {
        pushZoneRoom(zones, borders[singles[i]][0], singles[i]);
    }
    multis.sort();
    for (let i = 0; i < multis.length; i++) {
        const roomName = multis[i];
        const owners = borders[roomName];
        let best = null;
        let bestRank = Infinity;
        let bestLen = Infinity;
        for (let j = 0; j < owners.length; j++) {
            const owner = owners[j];
            const rank = ownerRank(owner);
            const len = zones[owner] ? zones[owner].length : 0;
            const better = best == null
                || rank < bestRank
                || (rank === bestRank && (len < bestLen || (len === bestLen && owner < best)));
            if (!better) continue;
            best = owner;
            bestRank = rank;
            bestLen = len;
        }
        if (best) pushZoneRoom(zones, best, roomName);
    }
    return zones;
}

function bordersFromByOwner(borders, idx, ct) {
    const harass = idx && idx.harassRemotes;
    const byOwner = idx && idx.byOwner;
    if (!harass || !harass.size || !byOwner) return;
    for (const user in byOwner) {
        if (!isThreatUser(user)) continue;
        const rooms = byOwner[user];
        if (!rooms || !rooms.length) continue;
        for (let i = 0; i < rooms.length; i++) {
            const owned = rooms[i];
            if (!owned || (owned.safemode && owned.safemode > ct)) continue;
            const name = owned.name;
            if (!name || !isThreatUser(owned.owner || user)) continue;
            const exits = exitsOf(name);
            if (!exits) continue;
            for (const dir in exits) {
                const remoteName = exits[dir];
                if (!harass.has(remoteName)) continue;
                if (!remoteStructurallyOk(remoteName)) continue;
                addBorder(borders, remoteName, user);
            }
        }
    }
}

function eachIndexedRemote(idx, fn) {
    if (idx && idx.harassRemotes && idx.harassRemotes.size) {
        for (const roomName of idx.harassRemotes) fn(roomName);
        return true;
    }
    return false;
}

function buildHarassZones() {
    const borders = Object.create(null);
    const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
    const ct = nowTick();
    bordersFromByOwner(borders, idx, ct);

    const filled = eachIndexedRemote(idx, (roomName) => {
        if (!remoteStructurallyOk(roomName)) return;
        const owners = ownersTouching(roomName, ct);
        for (let i = 0; i < owners.length; i++) addBorder(borders, roomName, owners[i]);
    });
    if (!filled && typeof INTEL !== 'undefined' && INTEL) {
        for (const roomName in INTEL) {
            if (!isValidHarassRemote(roomName)) continue;
            if (!remoteStructurallyOk(roomName)) continue;
            const owners = ownersTouching(roomName, ct);
            for (let i = 0; i < owners.length; i++) addBorder(borders, roomName, owners[i]);
        }
    }
    return assignZones(borders);
}

function partitionHarassZones() {
    const tick = nowTick();
    const cached = global._harassZones;
    if (cached && cached.tick === tick && cached.zones) return cached.zones;
    const zones = buildHarassZones();
    global._harassZones = {tick: tick, zones: zones};
    return zones;
}

function coolBook() {
    if (!global._harassCool) global._harassCool = Object.create(null);
    return global._harassCool;
}

function coolKey(owner, roomName) {
    return owner + '\x1f' + roomName;
}

function noteHarassDrivenOut(owner, roomName, now) {
    if (!owner || !roomName) return;
    const t = nowTick(now);
    const book = coolBook();
    book[coolKey(owner, roomName)] = t + HARASS_COOLDOWN_TICKS;
    for (const key in book) {
        if (book[key] <= t) delete book[key];
    }
}

function harassRoomCooled(owner, roomName, now) {
    if (!owner || !roomName) return false;
    const book = global._harassCool;
    if (!book) return false;
    const key = coolKey(owner, roomName);
    const until = book[key];
    if (!until) return false;
    if (until > nowTick(now)) return true;
    delete book[key];
    return false;
}

function remoteOpen(owner, roomName, now) {
    if (!roomName || isManuallyAvoidedRoom(roomName)) return false;
    const intel = intelOf(roomName);
    if (!intel || intel.owner || intel.towers) return false;
    if (!intel.sources || intel.isHighway || intel.sk) return false;
    if (intel.safemode && intel.safemode > nowTick(now)) return false;
    if (exitCount(roomName) <= 1) return false;
    if (owner && harassRoomCooled(owner, roomName, now)) return false;
    return true;
}

function remoteEligible(owner, roomName, now) {
    if (!remoteOpen(owner, roomName, now)) return false;
    const zones = partitionHarassZones();
    if (owner) {
        const list = zones[owner];
        return !!(list && list.indexOf(roomName) !== -1);
    }
    for (const zoneOwner in zones) {
        if (zones[zoneOwner].indexOf(roomName) === -1) continue;
        if (!harassRoomCooled(zoneOwner, roomName, now)) return true;
    }
    return false;
}

function eligibleRemotes(owner, visited, now) {
    if (!owner) return [];
    const list = partitionHarassZones()[owner];
    if (!list || !list.length) return [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const roomName = list[i];
        if (visited && visited.indexOf(roomName) !== -1) continue;
        if (!remoteOpen(owner, roomName, now)) continue;
        out.push(roomName);
    }
    return out;
}

function creepList(creeps) {
    if (creeps) return creeps;
    const pool = global.world && global.world.militaryCreeps;
    if (Array.isArray(pool) && pool.length) return pool;
    const out = [];
    if (typeof Game === 'undefined' || !Game.creeps) return out;
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        if (creep) out.push(creep);
    }
    return out;
}

function tallyLiveHarassers(creeps) {
    const counts = Object.create(null);
    let total = 0;
    let unassigned = 0;
    const list = creepList(creeps);
    for (let i = 0; i < list.length; i++) {
        const mem = list[i] && list[i].memory;
        if (!mem || mem.operation !== 'harass') continue;
        total++;
        const owner = mem.harassOwner || (mem.other && mem.other.harassOwner) || null;
        if (!owner || !isThreatUser(owner)) {
            unassigned++;
            continue;
        }
        counts[owner] = (counts[owner] || 0) + 1;
    }
    return {counts: counts, total: total, unassigned: unassigned};
}

function harassmentBudget(combatReady, threatCount, warCount, campaignOn, poolSize, ratio, hardCap) {
    if (!poolSize) return 0;
    const share = typeof ratio === 'number' ? ratio : 0.15;
    const cap = typeof hardCap === 'number' ? hardCap : 3;
    return Math.min(
        Math.max(1, Math.ceil((combatReady || 0) * share)),
        Math.max(threatCount || 0, warCount || 0, campaignOn ? 1 : 0),
        poolSize,
        cap
    );
}

function harassAssignment(owner) {
    return 'hz:' + owner;
}

function harassOwnerOf(memory) {
    if (!memory) return null;
    return memory.harassOwner || (memory.other && memory.other.harassOwner) || null;
}

// Desired totals, not extras. Least-covered owners get the next body.
// Rank breaks a tie so a campaign is staffed before a quiet threat.
function planHarassAssignments(zones, budget, liveCounts, totalLive) {
    const cap = budget | 0;
    if (cap <= 0 || !zones) return [];
    const live = liveCounts || {};
    let slots = cap - (totalLive || 0);
    if (slots < 0) slots = 0;

    const owners = [];
    const roomCount = Object.create(null);
    for (const owner in zones) {
        const rooms = zones[owner];
        if (!rooms || !rooms.length || !isThreatUser(owner)) continue;
        owners.push(owner);
        roomCount[owner] = rooms.length;
    }
    if (!owners.length) return [];

    const desired = Object.create(null);
    for (let i = 0; i < owners.length; i++) {
        const owner = owners[i];
        const have = live[owner] || 0;
        desired[owner] = have > roomCount[owner] ? roomCount[owner] : have;
    }

    // Over-budget live harassers are not replaced. Shed desired seats until the
    // total fits the cap. Worst rank loses first, then fewer rooms, then last name.
    let sum = 0;
    for (let i = 0; i < owners.length; i++) sum += desired[owners[i]];
    while (sum > cap) {
        let worst = null;
        let worstHave = -1;
        let worstRank = -1;
        let worstRooms = Infinity;
        for (let i = 0; i < owners.length; i++) {
            const owner = owners[i];
            const have = desired[owner];
            if (have <= 0) continue;
            const rank = ownerRank(owner);
            const rooms = roomCount[owner];
            const worse = worst == null
                || have > worstHave
                || (have === worstHave && (rank > worstRank
                    || (rank === worstRank && (rooms < worstRooms || (rooms === worstRooms && owner > worst)))));
            if (!worse) continue;
            worst = owner;
            worstHave = have;
            worstRank = rank;
            worstRooms = rooms;
        }
        if (!worst) break;
        desired[worst]--;
        sum--;
    }

    while (slots > 0) {
        let best = null;
        let bestHave = Infinity;
        let bestRank = Infinity;
        let bestRooms = -1;
        for (let i = 0; i < owners.length; i++) {
            const owner = owners[i];
            const have = desired[owner] || 0;
            if (have >= roomCount[owner]) continue;
            const rank = ownerRank(owner);
            const rooms = roomCount[owner];
            const better = best == null
                || have < bestHave
                || (have === bestHave && (rank < bestRank
                    || (rank === bestRank && (rooms > bestRooms || (rooms === bestRooms && owner < best)))));
            if (!better) continue;
            best = owner;
            bestHave = have;
            bestRank = rank;
            bestRooms = rooms;
        }
        if (!best) break;
        desired[best] = (desired[best] || 0) + 1;
        slots--;
    }

    const out = [];
    for (let i = 0; i < owners.length; i++) {
        const owner = owners[i];
        if (desired[owner] > 0) out.push({owner: owner, count: desired[owner]});
    }
    return out;
}

function fallbackOwner(zones, liveCounts, skip) {
    let best = null;
    let bestHave = Infinity;
    let bestRank = Infinity;
    let bestRooms = -1;
    const live = liveCounts || {};
    for (const owner in zones) {
        if (skip && skip[owner]) continue;
        const rooms = zones[owner];
        if (!rooms || !rooms.length || !isThreatUser(owner)) continue;
        const have = live[owner] || 0;
        const rank = ownerRank(owner);
        const better = best == null
            || have < bestHave
            || (have === bestHave && (rank < bestRank
                || (rank === bestRank && (rooms.length > bestRooms || (rooms.length === bestRooms && owner < best)))));
        if (!better) continue;
        best = owner;
        bestHave = have;
        bestRank = rank;
        bestRooms = rooms.length;
    }
    return best;
}

function rememberOwner(memory, owner) {
    if (owner) memory.harassOwner = owner;
    else delete memory.harassOwner;
    if (!memory.other) memory.other = {};
    if (owner) memory.other.harassOwner = owner;
    else delete memory.other.harassOwner;
    if (owner) memory.assignment = harassAssignment(owner);
    else delete memory.assignment;
}

function candidatesFor(owner, memory, now) {
    let visited = memory.other.visited || [];
    let list = eligibleRemotes(owner, visited, now);
    if (!list.length && visited.length) {
        visited = [];
        memory.other.visited = visited;
        list = eligibleRemotes(owner, visited, now);
    }
    return list;
}

function busyHarassTargets() {
    const tick = nowTick();
    const cached = global._harassBusy;
    if (cached && cached.tick === tick) return cached.map;
    const map = Object.create(null);
    const list = creepList();
    for (let i = 0; i < list.length; i++) {
        const creep = list[i];
        const mem = creep && creep.memory;
        if (!mem || mem.operation !== 'harass' || !mem.targetRoom) continue;
        map[mem.targetRoom] = creep.name || true;
    }
    global._harassBusy = {tick: tick, map: map};
    return map;
}

function chooseRemote(candidates, selfName) {
    if (!candidates || !candidates.length) return null;
    let pool = candidates;
    if (candidates.length > 1) {
        const busy = busyHarassTargets();
        const open = [];
        for (let i = 0; i < candidates.length; i++) {
            const who = busy[candidates[i]];
            if (!who || who === selfName) open.push(candidates[i]);
        }
        if (open.length) pool = open;
    }
    if (pool.length === 1) return pool[0];
    if (typeof _ !== 'undefined' && _.sample) return _.sample(pool);
    return pool[0];
}

function selectHarassRemote(memory, now, selfName) {
    if (!memory) return null;
    if (!memory.other) memory.other = {};
    const t = nowTick(now);
    let owner = harassOwnerOf(memory);
    if (owner && !isThreatUser(owner)) owner = null;

    let candidates = owner ? candidatesFor(owner, memory, t) : [];
    if (!candidates.length) {
        const zones = partitionHarassZones();
        const live = tallyLiveHarassers();
        const tried = Object.create(null);
        if (owner) tried[owner] = true;
        for (let n = 0; n < 8 && !candidates.length; n++) {
            const next = fallbackOwner(zones, live.counts, tried);
            if (!next) break;
            tried[next] = true;
            owner = next;
            memory.other.visited = [];
            candidates = eligibleRemotes(owner, [], t);
        }
    }

    if (owner) rememberOwner(memory, owner);
    else if (harassOwnerOf(memory)) rememberOwner(memory, null);
    if (!candidates.length) {
        if (memory.targetRoom && !remoteEligible(harassOwnerOf(memory), memory.targetRoom, t)) {
            memory.targetRoom = undefined;
        }
        return null;
    }

    const visited = memory.other.visited || (memory.other.visited = []);
    const current = memory.targetRoom;
    if (current && visited.indexOf(current) === -1) visited.push(current);
    const pick = chooseRemote(candidates, selfName);
    memory.targetRoom = pick;
    memory.destination = undefined;
    delete memory.other.responseTick;
    return pick;
}

module.exports = {
    collectThreatRemotes,
    partitionHarassZones,
    planHarassAssignments,
    harassmentBudget,
    harassAssignment,
    tallyLiveHarassers,
    selectHarassRemote,
    eligibleRemotes,
    noteHarassDrivenOut,
    harassRoomCooled,
    harassOwnerOf,
    remoteEligible,
    isManuallyAvoidedRoom,
    HARASS_COOLDOWN_TICKS,
};
