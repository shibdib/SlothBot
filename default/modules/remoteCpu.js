/*
 * Per-remote CPU versus the energy it delivers.
 *
 * Creep CPU is the role time already measured around `new Role`. Body energy
 * is the cost spread across CREEP_LIFE_TIME, split into spawn (miner, reserver,
 * builder), haul, and defense. Net energy is the tracker's harvest rate minus
 * those three. The CPU rank still uses that same net. Numbers stay on the heap
 * and are copied onto segment 30 as remotes.<room>.cpu / .energy / .energyPerCpu.
 *
 * A far remote is dropped only while the account is under CPU pressure, only
 * after its energy per CPU has stayed under REMOTE_CPU_DROP_RATIO of the
 * empire median for a long window, and never when it shares an exit with an
 * owned room. One drop per cooldown. Holds stay until pressure has been gone.
 */

const WINDOW_TICKS = 100;
const WINDOW_BUCKETS = 30;
const MIN_WINDOW = 1500;
const MIN_ROOMS = 3;
const MIN_CPU = 0.15;
const PRESSURE_RATIO = 0.9;
const PRESSURE_BUCKET = 5000;
const PRESSURE_SAMPLES = 10;
const DEFAULT_DROP_RATIO = 0.5;
const HYSTERESIS_TICKS = 800;
const DROP_COOLDOWN = 1500;
const HOLD_TICKS = 3000;
const CALM_TICKS = 500;
const SAMPLE_CAP = 30;

const REMOTE_ROLES = {
    remoteHarvester: 1,
    remoteHauler: 1,
    reserver: 1,
    remoteBuilder: 1,
    roadBuilder: 1,
    SKAttacker: 1,
    invaderKillerSk: 1,
    commodityMiner: 1,
};

function round1(v) {
    return Math.round((+v || 0) * 10) / 10;
}

function bag() {
    if (!global._remoteCpu) {
        global._remoteCpu = {
            tick: -1,
            tickCpu: Object.create(null),
            spawns: [],
            rooms: Object.create(null),
            samples: [],
            lastDrop: 0,
            calmSince: 0,
            dropTick: -1,
            decision: null,
        };
    }
    return global._remoteCpu;
}

function dropRatio() {
    const v = typeof REMOTE_CPU_DROP_RATIO === 'number' ? REMOTE_CPU_DROP_RATIO : DEFAULT_DROP_RATIO;
    return v > 0 && v < 1 ? v : DEFAULT_DROP_RATIO;
}

function isOwnedRoom(roomName) {
    if (!roomName) return false;
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && typeof MY_ROOM_SET.has === 'function'
        && MY_ROOM_SET.has(roomName)) return true;
    return typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.indexOf(roomName) !== -1;
}

function remoteRoomOf(mem) {
    if (!mem || !REMOTE_ROLES[mem.role]) return null;
    if (mem.role === 'remoteHauler') return (mem.other && mem.other.remoteRoom) || null;
    const dest = mem.destination || (mem.other && mem.other.remoteRoom) || null;
    if (!dest || dest === mem.colony) return null;
    return dest;
}

function noteRemoteCreepCpu(creep, spent) {
    if (!(spent > 0) || !creep || !creep.memory) return;
    const room = remoteRoomOf(creep.memory);
    if (!room || isOwnedRoom(room)) return;
    const b = bag();
    b.tickCpu[room] = (b.tickCpu[room] || 0) + spent;
}

function costKind(memory) {
    const role = memory && memory.role;
    if (role === 'remoteHauler') return 'haul';
    if (role === 'SKAttacker' || role === 'invaderKillerSk') return 'defense';
    return 'spawn';
}

function emptyCost() {
    return {spawn: 0, haul: 0, defense: 0};
}

function noteRemoteSpawn(memory, cost) {
    const room = remoteRoomOf(memory);
    if (!room || isOwnedRoom(room) || !(cost > 0)) return;
    const life = (typeof CREEP_LIFE_TIME === 'number' && CREEP_LIFE_TIME > 0) ? CREEP_LIFE_TIME : 1500;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    bag().spawns.push({r: room, per: cost / life, until: now + life, k: costKind(memory)});
}

function roomRec(b, room) {
    let rec = b.rooms[room];
    if (!rec) {
        rec = b.rooms[room] = {
            buckets: [],
            cur: {cpu: 0, spawn: 0, haul: 0, defense: 0, n: 0},
            badSince: 0,
            badSeen: 0,
        };
    }
    return rec;
}

function harvestRate(room) {
    try {
        const snap = require('module.energyTracker').snapshot(room);
        if (!snap || !(snap.samples > 0)) return null;
        return +snap.income || 0;
    } catch (e) {
        return null;
    }
}

function closeBucket(room, rec) {
    const n = rec.cur.n || 1;
    const cpu = rec.cur.cpu / n;
    const spawn = rec.cur.spawn / n;
    const haul = (rec.cur.haul || 0) / n;
    const defense = (rec.cur.defense || 0) / n;
    const income = harvestRate(room);
    const cost = spawn + haul + defense;
    rec.buckets.push({
        cpu: cpu,
        energy: income == null ? null : income - cost,
        energyIn: income == null ? null : income,
        spawn: spawn,
        haul: haul,
        defense: defense,
        n: n,
    });
    if (rec.buckets.length > WINDOW_BUCKETS) rec.buckets.shift();
    rec.cur = {cpu: 0, spawn: 0, haul: 0, defense: 0, n: 0};
}

function foldTick() {
    if (typeof Game === 'undefined') return;
    const b = bag();
    if (b.tick === Game.time) return;
    b.tick = Game.time;

    const watch = typeof Memory !== 'undefined' && Memory.cpuWatch;
    const used = watch && watch.lastCpu;
    if (used > 0) {
        b.samples.push(used);
        if (b.samples.length > SAMPLE_CAP) b.samples.shift();
    }

    const now = Game.time;
    const spawnNow = Object.create(null);
    const spawns = b.spawns;
    let w = 0;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || s.until <= now) continue;
        spawns[w++] = s;
        let row = spawnNow[s.r];
        if (!row) row = spawnNow[s.r] = emptyCost();
        const kind = s.k === 'haul' || s.k === 'defense' ? s.k : 'spawn';
        row[kind] += s.per;
    }
    spawns.length = w;

    const seen = Object.create(null);
    for (const room in b.tickCpu) seen[room] = 1;
    for (const room in spawnNow) seen[room] = 1;
    for (const room in seen) {
        const rec = roomRec(b, room);
        const cost = spawnNow[room];
        rec.cur.cpu += b.tickCpu[room] || 0;
        rec.cur.spawn += cost ? cost.spawn : 0;
        rec.cur.haul = (rec.cur.haul || 0) + (cost ? cost.haul : 0);
        rec.cur.defense = (rec.cur.defense || 0) + (cost ? cost.defense : 0);
        rec.cur.n++;
        if (rec.cur.n >= WINDOW_TICKS) closeBucket(room, rec);
    }
    b.tickCpu = Object.create(null);
    refreshHolds(b);
}

function cpuUnderPressure(avgCpu, limit, bucket) {
    if (bucket != null && bucket < PRESSURE_BUCKET) return true;
    if (!(limit > 0) || !(avgCpu > 0)) return false;
    return avgCpu > limit * PRESSURE_RATIO;
}

function pressureNow(b) {
    const cpu = (typeof Game !== 'undefined' && Game.cpu) || {};
    let sum = 0;
    const samples = b.samples;
    if (samples.length >= PRESSURE_SAMPLES) {
        for (let i = 0; i < samples.length; i++) sum += samples[i];
        if (cpuUnderPressure(sum / samples.length, cpu.limit || 0, cpu.bucket)) return true;
    }
    return cpu.bucket != null && cpu.bucket < PRESSURE_BUCKET;
}

function refreshHolds(b) {
    if (typeof Memory === 'undefined') return;
    const hot = pressureNow(b);
    if (hot) {
        b.calmSince = 0;
        const hold = Memory._cpuDrop;
        if (!hold) return;
        const extend = Game.time + CALM_TICKS;
        for (const room in hold) {
            if (hold[room] < extend) hold[room] = extend;
        }
        return;
    }
    if (!b.calmSince) b.calmSince = Game.time;
    if (Game.time - b.calmSince >= CALM_TICKS && Memory._cpuDrop) Memory._cpuDrop = {};
}

function windowStats(room) {
    const rec = bag().rooms[room];
    if (!rec) return null;
    let cpu = 0;
    let n = 0;
    let energy = 0;
    let energyIn = 0;
    let spawn = 0;
    let haul = 0;
    let defense = 0;
    let eN = 0;
    const buckets = rec.buckets;
    for (let i = 0; i < buckets.length; i++) {
        const item = buckets[i];
        cpu += item.cpu * item.n;
        n += item.n;
        if (item.energy != null) {
            energy += item.energy * item.n;
            const inn = item.energyIn != null
                ? item.energyIn
                : item.energy + (item.spawn || 0) + (item.haul || 0) + (item.defense || 0);
            energyIn += inn * item.n;
            spawn += (item.spawn || 0) * item.n;
            haul += (item.haul || 0) * item.n;
            defense += (item.defense || 0) * item.n;
            eN += item.n;
        }
    }
    if (rec.cur && rec.cur.n) {
        cpu += rec.cur.cpu;
        n += rec.cur.n;
    }
    if (!n) return null;
    const cpuAvg = cpu / n;
    const energyAvg = eN ? energy / eN : 0;
    return {
        room: room,
        cpu: cpuAvg,
        energy: energyAvg,
        energyIn: eN ? energyIn / eN : 0,
        spawn: eN ? spawn / eN : 0,
        haul: eN ? haul / eN : 0,
        defense: eN ? defense / eN : 0,
        net: energyAvg,
        energyPerCpu: cpuAvg > 0.01 ? energyAvg / cpuAvg : 0,
        ticks: n,
        energyTicks: eN,
        badSince: rec.badSince || 0,
        badSeen: rec.badSeen || 0,
    };
}

function resetWindow(room) {
    const rec = bag().rooms[room];
    if (!rec) return;
    rec.buckets = [];
    rec.cur = {cpu: 0, spawn: 0, haul: 0, defense: 0, n: 0};
}

function statsFor(room) {
    const s = windowStats(room);
    if (!s) return null;
    return {
        cpu: round1(s.cpu),
        energy: round1(s.energy),
        energyPerCpu: s.cpu > 0.01 ? round1(s.energy / s.cpu) : 0,
    };
}

function exitNeighborOfOwned(remoteName) {
    const owned = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < owned.length; i++) {
        const exits = (typeof roomExits === 'function' ? roomExits(owned[i]) : null)
            || (typeof Game !== 'undefined' && Game.map && Game.map.describeExits && Game.map.describeExits(owned[i]));
        if (!exits) continue;
        for (const dir in exits) {
            if (exits[dir] === remoteName) return true;
        }
    }
    return false;
}

/**
 * Pure drop pick. `rows` carry cpu, energyPerCpu, ticks, energyTicks,
 * exitNeighbor, badSince, badSeen. Returns the room to drop, or null, and the
 * badSince/badSeen updates to persist (one evaluation, not one per colony).
 */
function pickRemoteToDrop(rows, opts) {
    const o = opts || {};
    const now = o.now || 0;
    const ratio = o.ratio > 0 && o.ratio < 1 ? o.ratio : DEFAULT_DROP_RATIO;
    const minTicks = o.minTicks || MIN_WINDOW;
    const hysteresis = o.hysteresis || HYSTERESIS_TICKS;
    const minCpu = o.minCpu != null ? o.minCpu : MIN_CPU;
    const updates = Object.create(null);
    if (!o.pressure) return {room: null, updates: updates, median: 0, cut: 0};
    if (o.lastDrop && now - o.lastDrop < (o.cooldown || DROP_COOLDOWN)) {
        return {room: null, updates: updates, median: 0, cut: 0};
    }
    const scored = [];
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.room) continue;
        if (!(row.ticks >= minTicks) || !(row.energyTicks >= minTicks)) continue;
        if (!(row.cpu >= minCpu)) continue;
        scored.push(row);
    }
    if (scored.length < (o.minRooms || MIN_ROOMS)) {
        return {room: null, updates: updates, median: 0, cut: 0};
    }
    const vals = [];
    for (let i = 0; i < scored.length; i++) vals.push(scored[i].energyPerCpu);
    vals.sort(function (a, b) { return a - b; });
    const mid = vals.length >> 1;
    const median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
    if (!(median > 0)) return {room: null, updates: updates, median: median, cut: 0};
    const cut = median * ratio;
    let worst = null;
    for (let i = 0; i < scored.length; i++) {
        const row = scored[i];
        const under = row.energyPerCpu < cut;
        const since = under ? (row.badSince || now) : 0;
        const seen = under ? now : 0;
        updates[row.room] = {badSince: since, badSeen: seen};
        if (row.exitNeighbor) continue;
        if (!under || !(since > 0) || now - since < hysteresis) continue;
        if (row.badSeen && now - row.badSeen > hysteresis) continue;
        if (!worst || row.energyPerCpu < worst.energyPerCpu) worst = row;
    }
    return {room: worst ? worst.room : null, updates: updates, median: median, cut: cut};
}

function assignedRows() {
    const rows = [];
    const seen = Object.create(null);
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    if (targets) {
        for (let i = 0; i < homes.length; i++) {
            const list = targets[homes[i]];
            if (!list) continue;
            for (let j = 0; j < list.length; j++) {
                const name = list[j] && list[j].room;
                if (!name || seen[name]) continue;
                seen[name] = 1;
                const stat = windowStats(name);
                if (!stat) continue;
                stat.exitNeighbor = exitNeighborOfOwned(name);
                rows.push(stat);
            }
        }
    }
    return rows;
}

function applyUpdates(updates) {
    const rooms = bag().rooms;
    for (const name in updates) {
        const rec = rooms[name];
        if (!rec) continue;
        rec.badSince = updates[name].badSince;
        rec.badSeen = updates[name].badSeen;
    }
}

function ownerOf(remoteName) {
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    if (!targets) return null;
    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            if (list[j] && list[j].room === remoteName) return homes[i];
        }
    }
    return null;
}

function applyDrop(roomName) {
    if (exitNeighborOfOwned(roomName)) return false;
    if (typeof Memory !== 'undefined') {
        if (!Memory._cpuDrop) Memory._cpuDrop = {};
        Memory._cpuDrop[roomName] = Game.time + HOLD_TICKS;
    }
    const owner = ownerOf(roomName);
    if (owner) {
        try {
            require('remoteMining').dropRemoteFromColony(owner, roomName);
        } catch (e) { /* spawn module still booting */
        }
    }
    bag().lastDrop = Game.time;
    return true;
}

function decisionThisTick() {
    const b = bag();
    if (b.dropTick === Game.time) return b.decision;
    b.dropTick = Game.time;
    const decision = pickRemoteToDrop(assignedRows(), {
        pressure: pressureNow(b),
        ratio: dropRatio(),
        now: Game.time,
        lastDrop: b.lastDrop,
    });
    applyUpdates(decision.updates);
    b.decision = decision;
    return decision;
}

function underPressure() {
    return pressureNow(bag());
}

function maybeDropOne(colonyName) {
    if (!colonyName || typeof Game === 'undefined') return null;
    const decision = decisionThisTick();
    if (!decision || !decision.room || decision.applied) return null;
    if (ownerOf(decision.room) !== colonyName) return null;
    decision.applied = true;
    return applyDrop(decision.room) ? decision.room : null;
}

function cpuDropActive(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._cpuDrop) return false;
    const until = Memory._cpuDrop[roomName];
    return !!(until && until > Game.time);
}

if (typeof global !== 'undefined') {
    global.noteRemoteCreepCpu = noteRemoteCreepCpu;
    global.noteRemoteSpawn = noteRemoteSpawn;
}

module.exports = {
    noteRemoteCreepCpu,
    noteRemoteSpawn,
    foldTick,
    statsFor,
    windowStats,
    resetWindow,
    costKind,
    remoteRoomOf,
    cpuUnderPressure,
    pickRemoteToDrop,
    maybeDropOne,
    underPressure,
    cpuDropActive,
    exitNeighborOfOwned,
    PRESSURE_RATIO,
    PRESSURE_BUCKET,
    DEFAULT_DROP_RATIO,
    MIN_WINDOW,
    HYSTERESIS_TICKS,
    DROP_COOLDOWN,
};
