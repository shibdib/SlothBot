/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote harvester staffing caps. Split out of spawnRemote.js.
 * Pure helpers: no module-level state, no requires back into spawnRemote.
 */

const remoteMining = require('remoteMining');

function maxRemoteHarvesters(room) {
    return remoteMining.remoteSourceStaffCap(room);
}

function assignedRemoteSourceSet(roomName) {
    const set = new Set();
    const list = ROOM_REMOTE_TARGETS[roomName] || [];
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].source) set.add(list[i].source);
    }
    return set;
}

function mustStaffRemoteCount(room, ranked) {
    let n = 0;
    for (let i = 0; i < ranked.length; i++) {
        const s = ranked[i];
        if (remoteMining.isExitNeighbor(room.name, s.room) || remoteMining.isKeeperYieldRoom(s.room)) n++;
    }
    return n;
}

function spawnRemoteHarvesterCap(room, ranked) {
    return Math.max(maxRemoteHarvesters(room), mustStaffRemoteCount(room, ranked));
}

function remoteHarvesterCountsTowardCap(creep, assigned) {
    if (!creep || !creep.memory) return false;
    const sid = creep.memory.other && creep.memory.other.source;
    if (!sid || !assigned.has(sid)) return false;
    const dest = creep.memory.destination;
    const colony = creep.memory.colony;
    if (dest && colony && remoteMining.skGuardBlocksWork(colony, dest)) return false;
    return true;
}

module.exports = {
    maxRemoteHarvesters,
    assignedRemoteSourceSet,
    mustStaffRemoteCount,
    spawnRemoteHarvesterCap,
    remoteHarvesterCountsTowardCap,
};
