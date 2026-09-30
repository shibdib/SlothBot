/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Support creeps: labTech, explorers, mineral harvester, border patrol.
 */

const spawnState = require('spawnState');
const {getFlowContext, spawnEnergyState} = require('spawnFlow');
const {getCreepCount, getBodyAbilityPower} = require('spawnCounts');
const {queueCreepIfNeeded, clearRoomRoleQueue, clearOpQueueRole} = require('spawnQueue');
const {roomHasStableWorkingSet} = require('bodyHelpers');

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
    }
    return true;
}

let observerCoverageTick = -1;
let observerCoverage = false;

function empireHasObserver() {
    if (observerCoverageTick === Game.time) return observerCoverage;
    observerCoverageTick = Game.time;
    observerCoverage = false;
    const rooms = MY_ROOMS || [];
    for (let i = 0; i < rooms.length; i++) {
        const r = Game.rooms[rooms[i]];
        if (r && r.observer) {
            observerCoverage = true;
            break;
        }
    }
    return observerCoverage;
}

function getExplorerNeededCount(room) {
    if (!roomHasStableWorkingSet(room)) return 0;
    // Any live observer covers this job (range 10). Scouts still peek unknown exits.
    if (room.observer || empireHasObserver()) return 0;

    const rcl = (room.controller && room.controller.level) || room.level || 0;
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
    return !!other.memory.earlyWarning;
}

function findOwnedDefenseTarget(room) {
    const rooms = MY_ROOMS || [];
    let best = null;
    let bestDist = Infinity;
    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        if (r === room.name) continue;
        const other = Game.rooms[r];
        if (!ownedRoomNeedsHelp(other, INTEL[r])) continue;
        if (!room.routeSafe(r, 3, 999, 15)) continue;
        const dist = Game.map.getRoomLinearDistance(room.name, r);
        if (dist < bestDist) {
            bestDist = dist;
            best = r;
        }
    }
    return best;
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
    if (!spawnState.throttleReady(spawnState.miscTick, room.name, spawnState.MISC_INTERVAL)) return;
    const energyState = spawnEnergyState(room);
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const season = typeof IS_SEASON !== 'undefined' && IS_SEASON;
    const thorium = season ? room.thorium : null;
    const miningThorium = !!(rcl >= 6 && thorium && thorium.mineralAmount > 0);

    clearRoomRoleQueue(room.name, 'labTech');
    if (energyState >= 2 && room.storage && (room.terminal || room.factory || miningThorium)) {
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

    if (room.memory.dangerousAttack) return;

    const explorerCount = getExplorerNeededCount(room);
    if (explorerCount > 0) {
        // Season used to queue explorers at 1 and starve the RCL4–5 dump.
        const explorerPriority = (season && rcl >= 4)
            ? PRIORITIES.high : PRIORITIES.medium;
        queueCreepIfNeeded({
            colony: room,
            role: 'explorer',
            priority: explorerPriority + getCreepCount(undefined, 'explorer', undefined, undefined, room),
            numberNeeded: explorerCount
        });
    }

    // Extractors unlock at RCL 6. Mine as soon as the pad container exists.
    // Thorium first (non-renewable, dropped ore decays); regular mineral after.
    let queuedMineralHarvester = false;

    if (miningThorium && liveExtractorContainer(room, thorium.pos)) {
        queueCreepIfNeeded({
            room, role: 'mineralHarvester',
            priority: PRIORITIES.priority,
            numberNeeded: 1,
            misc: {boosts: [WORK]},
            assignment: thorium.id,
            other: {assignedMineral: thorium.id, thorium: true, source: thorium.id}
        });
        queuedMineralHarvester = true;
    }

    if (!queuedMineralHarvester) {
        const mineral = room.mineral;
        const mineralPad = rcl >= 6 && mineral && mineral.mineralAmount
            && liveExtractorContainer(room, mineral.pos);
        let spawnRegular = false;
        if (mineralPad && !miningThorium) {
            if (season) {
                spawnRegular = true;
            } else if (room.storage
                && room.storage.store.getFreeCapacity() >= STORAGE_CAPACITY * 0.1) {
                const {flowStressed} = getFlowContext(room);
                spawnRegular = energyState >= 1 && !flowStressed;
            }
        }
        if (spawnRegular) {
            queueCreepIfNeeded({
                room, role: 'mineralHarvester',
                priority: PRIORITIES.mineralHarvester,
                numberNeeded: 1, misc: {boosts: [WORK]},
                assignment: mineral.id,
                other: {assignedMineral: mineral.id, source: mineral.id}
            });
            queuedMineralHarvester = true;
        }
    }
    if (!queuedMineralHarvester) clearRoomRoleQueue(room.name, 'mineralHarvester');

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