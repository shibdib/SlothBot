/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Support creeps: labTech, explorers, mineral harvester, border patrol.
 */

const spawnState = require('spawnState');
const {getFlowContext, spawnEnergyState} = require('spawnFlow');
const {getCreepCount, getBodyAbilityPower} = require('spawnCounts');
const {queueCreepIfNeeded, clearRoomRoleQueue, clearOpQueueRole} = require('spawnQueue');
const {roomHasStableWorkingSet, roomInSpawnRecovery} = require('bodyHelpers');

function liveExtractorContainer(room, mineralPos) {
    if (!room || !mineralPos) return null;
    let container = Game.getObjectById(room.memory && room.memory.extractorContainer);
    if (container && container.structureType === STRUCTURE_CONTAINER
        && container.pos.getRangeTo(mineralPos) === 1) {
        return container;
    }
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (c && c.pos && c.pos.getRangeTo(mineralPos) === 1) {
            room.memory.extractorContainer = c.id;
            return c;
        }
    }
    return null;
}

/** Built extractor sitting on a deposit that still has resources, plus its pad. */
function extractorOnDeposit(room, mineral) {
    if (!room || !mineral || !(mineral.mineralAmount > 0)) return false;
    const extractor = room.extractor;
    if (!extractor || !extractor.pos.isEqualTo(mineral.pos)) return false;
    return !!liveExtractorContainer(room, mineral.pos);
}

function pickHarvestableDeposit(room, thorium, mineral) {
    if (extractorOnDeposit(room, thorium)) return thorium;
    if (extractorOnDeposit(room, mineral)) return mineral;
    return null;
}

function queueMineralHarvester(room, deposit, isThorium) {
    const other = isThorium
        ? {assignedMineral: deposit.id, thorium: true, source: deposit.id}
        : {assignedMineral: deposit.id, source: deposit.id};
    // Ahead of remotes so a ready pad is never parked behind remote staffing.
    queueCreepIfNeeded({
        room, role: 'mineralHarvester',
        priority: PRIORITIES.remoteHarvester - 0.5,
        numberNeeded: 1,
        misc: {boosts: [WORK]},
        assignment: deposit.id,
        other
    });
}

function colonyIntelFresh(room) {
    const exits = Game.map.describeExits(room.name);
    for (const dir in exits) {
        const r = exits[dir];
        const intel = INTEL[r];
        // tickDetected is only stamped on hostiles. Peaceful exits never
        // have it, so lastObservation is the actual "we looked" signal.
        if (!intel || !intel.lastObservation || intel.lastObservation + CREEP_LIFE_TIME < Game.time) return false;
        if (intel.sources == null && !(global.isHighwayRoomName && isHighwayRoomName(r))
            && !(global.isSectorCenterRoomName && isSectorCenterRoomName(r))) return false;
        // Source count from a cheap observer stamp is not enough to staff remotes.
        // SK rooms skip explorers; the attacker fills those IDs.
        if (intel.sources && !intel.owner && !(intel.remoteSourceData && intel.remoteSourceData.length)
            && !(global.isSourceKeeperRoomName && isSourceKeeperRoomName(r))) return false;
    }
    return true;
}

function getExplorerNeededCount(room) {
    if (!roomHasStableWorkingSet(room)) return 0;

    const rcl = (room.controller && room.controller.level) || room.level || 0;
    // A local observer covers adjacent snapshots. One RCL8 observer must not
    // zero explorers empire-wide — those rooms used to spawn a 1-MOVE scout
    // per unknown remote instead.
    if (room.observer && colonyIntelFresh(room)) return 0;
    if (room.observer) return 1;

    if (!room.storage && rcl <= 4) return 3;
    if (!room.storage || rcl <= 5) return 2;
    if (colonyIntelFresh(room)) return 1;
    return 2;
}

function ownedRoomNeedsHelp(other, intel) {
    if (!other) return false;
    if (intel && intel.requestingSupport) return true;
    if (other.memory.dangerousAttack) return true;
    if ((other.memory.defenseCooldown || 0) > Game.time) return true;
    return false;
}

function findOwnedDefenseTarget(room) {
    const rooms = MY_ROOMS || [];
    const needy = [];
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        if (r === room.name) continue;
        const other = Game.rooms[r];
        if (!ownedRoomNeedsHelp(other, INTEL[r])) continue;
        const dist = Game.map.getRoomLinearDistance(room.name, r);
        if (dist > 15) continue;
        needy.push({name: r, dist});
    }
    if (!needy.length) return null;
    needy.sort((a, b) => a.dist - b.dist || (a.name < b.name ? -1 : 1));
    for (let i = 0; i < needy.length; i++) {
        if (room.routeSafe(needy[i].name, 3, 999, 15)) return needy[i].name;
    }
    return null;
}

function isClosestDefenseOrigin(room, dest) {
    const minLevel = Math.max(4, (typeof MAX_LEVEL === 'number' ? MAX_LEVEL : 1) - 1);
    let best = room.name;
    let bestDist = Game.map.getRoomLinearDistance(room.name, dest);
    const rooms = MY_ROOMS || [];
    for (let i = 0; i < rooms.length; i++) {
        const r = Game.rooms[rooms[i]];
        if (!r || r.name === room.name) continue;
        if (r.level < minLevel) continue;
        if (r.memory.dangerousAttack) continue;
        const dist = Game.map.getRoomLinearDistance(r.name, dest);
        if (dist < bestDist || (dist === bestDist && r.name < best)) {
            bestDist = dist;
            best = r.name;
        }
    }
    return best === room.name;
}

function longbowCombatPower(room) {
    try {
        const ap = getBodyAbilityPower(room, 'longbow');
        return (ap.attack || 0) + (ap.effectiveHeal || 0) + ((ap.defense || 0) / 100);
    } catch (e) {
        return 0;
    }
}

function queueBorderPatrol(room, dest) {
    const intel = (typeof INTEL !== 'undefined' && INTEL[dest]) || {};
    const threat = intel.threatLevel || 0;
    const hostile = intel.hostilePower || 0;
    const one = longbowCombatPower(room);
    if (threat >= 3) {
        const duoPower = one * 2;
        const waitFor = (threat >= 4 || (one > 0 && duoPower * 1.25 < hostile)) ? 4 : 2;
        clearOpQueueRole('longbow', dest, 'borderPatrol');
        queueCreepIfNeeded({
            room, role: 'longbowSquad',
            priority: PRIORITIES.borderPatrol,
            numberNeeded: waitFor,
            destination: dest,
            operation: 'borderPatrol',
            misc: {waitFor, boosts: [RANGED_ATTACK, HEAL, MOVE]}
        });
        return;
    }
    clearOpQueueRole('longbowSquad', dest, 'borderPatrol');
    const needed = Math.max(1, Math.min(4, Math.ceil((Math.max(hostile, 1) * 1.5) / Math.max(one, 1))));
    queueCreepIfNeeded({
        room, role: 'longbow',
        priority: PRIORITIES.borderPatrol,
        numberNeeded: needed,
        destination: dest,
        operation: 'borderPatrol',
        other: {power: Math.max(0, hostile * 1.5 - (intel.friendlyPower || 0))}
    });
}

function findNeedyBorderPatrol(roomName) {
    const pool = (global.world && global.world.militaryCreeps) || Game.creeps;
    const list = Array.isArray(pool) ? pool : Object.values(pool);
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || !c.my || !c.memory) continue;
        if (c.memory.operation !== 'borderPatrol') continue;
        if (!c.memory.needsMoreSquadMembers || !c.memory.destination) continue;
        if (c.memory.colony !== roomName) continue;
        return c;
    }
    return undefined;
}

function miscCreepQueue(room) {
    if (roomInSpawnRecovery(room)) return;
    if (!spawnState.throttleReady(spawnState.miscTick, room.name, spawnState.MISC_INTERVAL)) return;
    const energyState = spawnEnergyState(room);
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const season = typeof IS_SEASON !== 'undefined' && IS_SEASON;
    const thorium = season ? room.thorium : null;
    const miningThorium = !!(rcl >= 6 && thorium && thorium.mineralAmount > 0);
    const harvestDeposit = rcl >= 6 ? pickHarvestableDeposit(room, thorium, room.mineral) : null;

    clearRoomRoleQueue(room.name, 'labTech');
    if ((energyState >= 2 && room.storage && (room.terminal || room.factory || miningThorium))
        || (harvestDeposit && (room.storage || room.terminal))) {
        queueCreepIfNeeded({room, role: 'labTech', priority: PRIORITIES.mineralHarvester, numberNeeded: 1});
    }

    if (room.level >= MAX_LEVEL - 1 && room.level >= 4 && !room.memory.dangerousAttack) {
        const needsDefense = findOwnedDefenseTarget(room);
        if (needsDefense && isClosestDefenseOrigin(room, needsDefense)) {
            const destIntel = INTEL[needsDefense] || {};
            const waitFor = ((destIntel.threatLevel || 0) >= 4) ? 4 : 2;
            const {trendOk} = getFlowContext(room);
            const hot = destIntel.requestingSupport || (Game.rooms[needsDefense] && Game.rooms[needsDefense].memory.dangerousAttack);
            queueCreepIfNeeded({
                room,
                role: 'longbowSquad',
                priority: (hot || (energyState > 1 && room.storage && trendOk)) ? PRIORITIES.priority : PRIORITIES.secondary,
                numberNeeded: waitFor,
                destination: needsDefense,
                misc: {waitFor, boosts: [RANGED_ATTACK, HEAL, MOVE]},
                operation: 'guard'
            });
        }
    }

    // Extractors unlock at RCL 6. A built extractor + pad on a deposit with
    // remaining resources must be harvested — energy, flow, and combat do not
    // park it. Thorium first when the extractor sits on it.
    clearRoomRoleQueue(room.name, 'mineralHarvester');
    if (harvestDeposit) {
        queueMineralHarvester(room, harvestDeposit, !!(thorium && harvestDeposit.id === thorium.id));
    }

    if (room.memory.dangerousAttack) return;

    const explorerCount = getExplorerNeededCount(room);
    if (explorerCount > 0) {
        // Season used to queue explorers at 1 and starve the RCL4–5 dump.
        // Incomplete neighbor intel used to be a high-priority scout per remote.
        const explorerPriority = (!colonyIntelFresh(room) || (season && rcl >= 4))
            ? PRIORITIES.high : PRIORITIES.medium;
        queueCreepIfNeeded({
            colony: room,
            role: 'explorer',
            priority: explorerPriority + getCreepCount(undefined, 'explorer', undefined, undefined, room),
            numberNeeded: explorerCount
        });
    }

    const needyBorderPatrol = findNeedyBorderPatrol(room.name);
    let needsBorderResponse = MY_ROOMS.find(r => {
        const other = Game.rooms[r];
        return other && other.memory.requestingBorderResponse && Game.map.getRoomLinearDistance(room.name, r) <= 4;
    });
    if (needsBorderResponse) {
        const responseRoom = Game.rooms[needsBorderResponse];
        needsBorderResponse = responseRoom && responseRoom.memory.requestingBorderResponse;
    }

    // Beat remotes (haulers, harvesters, reservers, road builders). A foothold
    // in a remote is more expensive than delayed remote staffing.
    if (needyBorderPatrol) {
        queueBorderPatrol(room, needyBorderPatrol.memory.destination);
    } else if (room.memory.borderPatrol && INTEL[room.memory.borderPatrol]) {
        queueBorderPatrol(room, room.memory.borderPatrol);
        room.memory.requestingBorderResponse = undefined;
    } else if (energyState && needsBorderResponse && INTEL[needsBorderResponse]) {
        queueBorderPatrol(room, needsBorderResponse);
    } else if (room.memory.borderPatrol) {
        room.memory.requestingBorderResponse = room.memory.borderPatrol;
    } else {
        room.memory.requestingBorderResponse = undefined;
    }
}

module.exports = {miscCreepQueue};