/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Module-level mutable state and tick throttles for the spawn system.
 */

const MILITARY_SUSTAIN_OPS = new Set(['roomDenial', 'remoteDenial', 'guard', 'rebuild', 'stronghold', 'borderPatrol', 'harass']);
const GLOBAL_QUEUE_FULL_SCAN_INTERVAL = 50;
const ESSENTIAL_INTERVAL = 10;
const MISC_INTERVAL = 12;
const REMOTE_INTERVAL = 5;
// One creep lifetime. A recycled or aborted contest does not re-queue inside it.
const CONTEST_REQUEUE_TICKS = 1500;
const contestedRemotes = {};

function creepLifeTime() {
    return (typeof CREEP_LIFE_TIME === 'number' && CREEP_LIFE_TIME > 0) ? CREEP_LIFE_TIME : 1500;
}

// A contested remote is not a targetRooms op. It is live while this colony
// still has it, or armed hostiles were seen within a creep lifetime.
function contestDestLive(colony, dest) {
    if (!dest) return false;
    if (colony && contestedRemotes[colony] === dest) return true;
    const intel = typeof INTEL !== 'undefined' && INTEL && INTEL[dest];
    return !!(intel && intel.armedHostile && intel.armedHostile + creepLifeTime() > Game.time);
}

function sweepContestBook(colony) {
    const mem = Memory.rooms[colony];
    const book = mem && mem._crc;
    if (!book || typeof book !== 'object') return null;
    for (const key in book) {
        if (!(book[key] > Game.time)) delete book[key];
    }
    if (!Object.keys(book).length) {
        delete mem._crc;
        return null;
    }
    return book;
}

function contestRequeueBlocked(colony, dest) {
    if (!colony || !dest) return false;
    if (typeof Memory === 'undefined' || !Memory || !Memory.rooms || !Memory.rooms[colony]) return false;
    const book = sweepContestBook(colony);
    return !!(book && book[dest] > Game.time);
}

function noteContestRecycle(colony, dest) {
    if (!colony || !dest) return;
    if (typeof Memory === 'undefined' || !Memory || !Memory.rooms || !Memory.rooms[colony]) return;
    const mem = Memory.rooms[colony];
    if (!mem._crc || typeof mem._crc !== 'object') mem._crc = {};
    const until = Game.time + CONTEST_REQUEUE_TICKS;
    if (!(mem._crc[dest] >= until)) mem._crc[dest] = until;
    for (const key in mem._crc) {
        if (key !== dest && !(mem._crc[key] > Game.time)) delete mem._crc[key];
    }
}

// Casualties are bodies that spawned, not queue writes that recycled at home.
function noteContestSpawn(dest) {
    if (!dest || typeof INTEL === 'undefined' || !INTEL || !INTEL[dest]) return false;
    const intel = INTEL[dest];
    if (!intel.contestingCount) intel.contestingCount = 1;
    else intel.contestingCount++;
    return true;
}

function noteContestBody(colony, role, operation, destination) {
    if (!destination) return false;
    const squad = operation === 'contestRemote';
    const solo = role === 'longbow' && !operation && contestedRemotes[colony] === destination;
    if (!squad && !solo) return false;
    return noteContestSpawn(destination);
}

function roomThrottleOffset(roomName) {
    if (!roomName) return 0;
    let h = 0;
    for (let i = 0; i < roomName.length; i++) h = (h + roomName.charCodeAt(i) * (i + 1)) | 0;
    return h >>> 0;
}

function throttleDue(tickMap, roomName, interval) {
    if (!interval || interval < 1) return true;
    const last = tickMap[roomName];
    if (last !== undefined && last + interval > Game.time) return false;
    // First run after global reset: stagger so 24 rooms do not all fire together.
    if (last === undefined && (Game.time % interval) !== (roomThrottleOffset(roomName) % interval)) {
        return false;
    }
    return true;
}

function throttleReady(tickMap, roomName, interval) {
    if (!throttleDue(tickMap, roomName, interval)) return false;
    tickMap[roomName] = Game.time;
    return true;
}

module.exports = {
    MILITARY_SUSTAIN_OPS,
    GLOBAL_QUEUE_FULL_SCAN_INTERVAL,
    ESSENTIAL_INTERVAL,
    MISC_INTERVAL,
    REMOTE_INTERVAL,
    energyOrder: {},
    orderStored: {},
    remoteRoomTargets: {},
    lastBuilt: {},
    buildTick: {},
    essentialTick: {},
    miscTick: {},
    remoteTick: {},
    lastRemoteRefresh: {},
    lastRemotePrune: {},
    contestedRemotes,
    blockedRemotes: {},
    lastGlobalOpSignature: '',
    waveHud: {},
    CONTEST_REQUEUE_TICKS,
    contestDestLive,
    contestRequeueBlocked,
    noteContestRecycle,
    noteContestSpawn,
    noteContestBody,
    throttleDue,
    throttleReady,
};