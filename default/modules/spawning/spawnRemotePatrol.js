/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote threat and border-patrol helpers, split out of spawnRemote.js.
 * Stateless: no module-level mutable state.
 */

const remoteMining = require('remoteMining');

function handleThreatLevel(room, remoteName) {
    if (!remoteName || !INTEL[remoteName]) return;
    if (remoteMining.isKeeperYieldRoom(remoteName) || INTEL[remoteName].sk) return;
    room.memory.borderPatrol = remoteName;
    // Queue on the remote pass (every 5 ticks) instead of waiting on misc
    // (every 12). Civilians have already fled; the body has to start now.
    try {
        require('spawnMisc').queueBorderPatrol(room, remoteName);
    } catch (e) { /* spawnMisc optional in harness extracts */
    }
}

function remoteCreepArmed(creep) {
    if (!creep) return false;
    return require('module.homeDefense').classifyHostileBody(creep.body).armed;
}

// The origin's live remote assignments. A room not in here is abandoned.
function isAssignedRemote(remoteName, homeName) {
    if (!remoteName || !homeName) return false;
    const targets = ROOM_REMOTE_TARGETS[homeName];
    if (!targets) return false;
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].room === remoteName) return true;
    }
    return false;
}

function assignedRemoteNeedsPatrol(remoteName, homeName) {
    if (!remoteName) return false;
    const intel = INTEL[remoteName];
    if (!intel) return false;
    // SK and sector-center: abandon the wave. Longbows pathing through
    // keepers is worse than waiting out invaderTTL.
    if (intel.sk || remoteMining.isKeeperYieldRoom(remoteName)) return false;
    const vis = Game.rooms[remoteName];
    const homeDefense = require('module.homeDefense');
    let armed = false;
    let unarmedPlayer = false;
    let player = false;
    let ttl = 0;
    if (vis) {
        const hostiles = vis.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            const owner = c.owner && c.owner.username;
            const cls = homeDefense.classifyHostileBody(c.body, owner);
            if (cls.unarmedPlayer) {
                unarmedPlayer = true;
                if ((c.ticksToLive || 0) > ttl) ttl = c.ticksToLive;
                continue;
            }
            if (!cls.armed) continue;
            armed = true;
            if (owner && owner !== 'Invader' && owner !== 'Source Keeper') player = true;
            if ((c.ticksToLive || 0) > ttl) ttl = c.ticksToLive;
        }
        // Vision wins. A threatLevel left from the last look is not a patrol.
        if (!armed && !unarmedPlayer) return false;
    } else if ((intel.threatLevel || 0) > 1 && (intel.invaderTTL || 0) > Game.time) {
        armed = true;
        player = (intel.threatLevel || 0) >= 3;
        ttl = intel.invaderTTL - Game.time;
    }
    // An unarmed player (CARRY/MOVE hauler) needs a patrol only in a remote
    // this origin works. An abandoned room is not a patrol.
    if (!armed && unarmedPlayer && !isAssignedRemote(remoteName, homeName)) return false;
    if (!armed && !unarmedPlayer) return false;
    const distance = homeName && Game.map && Game.map.getRoomLinearDistance
        ? Game.map.getRoomLinearDistance(homeName, remoteName)
        : 1;
    const plan = require('module.homeDefense').remoteResponsePlan({
        armed: armed,
        unarmedPlayer: unarmedPlayer && !armed,
        player,
        threatLevel: player ? Math.max(intel.threatLevel || 0, 3) : (intel.threatLevel || 2),
        hostilePower: intel.hostilePower || 1,
        parts: intel.hostileParts,
        boosted: !!intel.hostileBoosted,
        ttl,
        distance,
    });
    return plan.queue !== 'none';
}

function findAssignedRemoteThreat(room, extraRooms) {
    const seen = new Set();
    const consider = (rName) => {
        if (!rName || seen.has(rName)) return false;
        seen.add(rName);
        return assignedRemoteNeedsPatrol(rName, room.name);
    };
    const targets = ROOM_REMOTE_TARGETS[room.name];
    if (targets) {
        for (let i = 0; i < targets.length; i++) {
            if (consider(targets[i] && targets[i].room)) return targets[i].room;
        }
    }
    if (extraRooms) {
        for (const rName of extraRooms) {
            if (consider(rName)) return rName;
        }
    }
    return undefined;
}

module.exports = {
    handleThreatLevel, remoteCreepArmed, isAssignedRemote,
    assignedRemoteNeedsPatrol, findAssignedRemoteThreat,
};
