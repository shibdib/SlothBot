/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Invader core clearing for owned and remote rooms, split out of spawnRemote.js.
 * The per-tick caches below live only in this module.
 */

const remoteMining = require('remoteMining');
const {queueCreepIfNeeded} = require('spawnQueue');

const CORE_CLEAR_MAX_ROOMS = 2;
let coreClearTick = -1;
const coreClearCache = Object.create(null);

/**
 * True when we own the room, or it is on one of our remote lists (ROOM_REMOTE_TARGETS
 * or INTEL remoteRoom) for the given colony and no ally holds it.
 */
function coreClearTargetIsOurs(remoteName, colony) {
    const room = Game.rooms[remoteName];
    if (room && room.controller && room.controller.my) return true;
    if (!colony) return false;
    const intel = INTEL[remoteName];
    const listed = (intel && intel.remoteRoom) || [];
    const targets = ROOM_REMOTE_TARGETS[colony] || [];
    const isListed = listed.indexOf(colony) !== -1 || targets.some(s => s.room === remoteName);
    if (!isListed) return false;
    return !remoteMining.allyHoldsRemote(colony, remoteName);
}

/** The one owned RCL4+ room within CORE_CLEAR_MAX_ROOMS that clears a level-0 core. */
function coreClearColony(remoteName) {
    if (!remoteName) return null;
    if (coreClearTick !== Game.time) {
        coreClearTick = Game.time;
        for (const key in coreClearCache) delete coreClearCache[key];
    }
    if (remoteName in coreClearCache) return coreClearCache[remoteName];
    const intel = INTEL[remoteName];
    const listed = (intel && intel.remoteRoom) || [];
    const candidates = [];
    for (const name in Game.rooms) {
        const room = Game.rooms[name];
        if (!room.controller || !room.controller.my || room.controller.level < 4) continue;
        const linear = Game.map.getRoomLinearDistance(name, remoteName);
        if (linear > CORE_CLEAR_MAX_ROOMS) continue;
        const targets = ROOM_REMOTE_TARGETS[name] || [];
        const isListed = name === remoteName || listed.indexOf(name) !== -1 || targets.some(s => s.room === remoteName);
        if (!isListed) continue;
        candidates.push({name: name, linear: linear, level: room.controller.level});
    }
    candidates.sort((a, b) => {
        if (a.linear !== b.linear) return a.linear - b.linear;
        if (a.level !== b.level) return b.level - a.level;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    const pick = candidates.length ? candidates[0].name : null;
    coreClearCache[remoteName] = pick;
    return pick;
}

let coreClearAssignTick = -1;
let coreClearByColony = Object.create(null);

/**
 * Walk INTEL once per tick and group clearable cores by the colony that
 * should handle them. queueLevelZeroCoreClears used to scan every INTEL
 * key from every colony, which cost ~1.6 CPU/tick.
 */
function coreClearAssignments() {
    if (coreClearAssignTick === Game.time) return coreClearByColony;
    coreClearAssignTick = Game.time;
    coreClearByColony = Object.create(null);
    const avoid = Memory.avoidRemotes || [];
    for (const remoteName in INTEL) {
        if (avoid.indexOf(remoteName) !== -1) continue;
        if (!remoteMining.clearableInvaderCore(remoteName)) continue;
        if (!INTEL[remoteName].sources) continue;
        const colony = coreClearColony(remoteName);
        if (!colony || !coreClearTargetIsOurs(remoteName, colony)) continue;
        const list = coreClearByColony[colony] || (coreClearByColony[colony] = []);
        list.push(remoteName);
    }
    return coreClearByColony;
}

/** Level 0-1 invader cores in our owned rooms or on our remote lists (not allied) get a clearing attacker. */
function queueLevelZeroCoreClears(room, activeRemotes) {
    // remoteCreepQueue is already throttled per room (REMOTE_INTERVAL). A
    // second 10-tick skip meant every other remote pass ignored a new core.
    const active = activeRemotes || [];
    const assigned = coreClearAssignments()[room.name] || [];
    for (let i = 0; i < assigned.length; i++) {
        const remoteName = assigned[i];
        if (active.indexOf(remoteName) !== -1) continue;
        handleInvaderCore(room, remoteName);
    }
}

function handleInvaderCore(room, remoteName) {
    if (!INTEL[remoteName] || INTEL[remoteName].obstacles) return;
    if (!coreClearTargetIsOurs(remoteName, room.name)) return;
    // SK cores sit on keeper pads. A generic attacker dies to keepers; abandon
    // like an invader wave (skCombatBlocksMining) until the core is gone.
    if (remoteMining.isSkRoomName(remoteName)) return;
    // L2+ / towers are a skip, not a suicide attacker.
    if (!remoteMining.clearableInvaderCore(remoteName)) return;
    // Armed guards are a patrol, not a second body on the same core.
    const vis = Game.rooms[remoteName];
    if (vis && vis.hostileCreeps && vis.hostileCreeps.length) return;
    const coreIntel = INTEL[remoteName];
    if ((coreIntel.threatLevel || 0) > 1 && (coreIntel.invaderTTL || 0) > Game.time) return;
    queueCreepIfNeeded({
        room, role: 'attacker', priority: PRIORITIES.drone - 0.5,
        numberNeeded: 1, destination: remoteName
    });
}

module.exports = {
    coreClearTargetIsOurs, coreClearColony, coreClearAssignments,
    queueLevelZeroCoreClears, handleInvaderCore,
};
