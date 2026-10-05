/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Military operation planning and target selection.
 *
 * HOLD_SECTOR crush runs first: any non-friendly owner in a highway sector
 * we occupy is opened immediately (camping occupy for naked/fresh rooms,
 * roomDenial for bunkers). Independent of WAR_TARGETS. Fresh RCL<=3 skips
 * ATTACK_COOLDOWN. Established rooms use the normal siege path and cooldown.
 *
 * Sieges open rooms in a 3-hop Manhattan ring around the closest war-target
 * dest to the empire center, regardless of owner. Unused SIEGE_LIMIT stays
 * idle. If the ring is on cooldown, one stretch dest is allowed — but only
 * with a T3 combat stockpile and an active enemy. Peace is fine.
 * Occupy / remoteDenial stay one non-siege op per user, nearest users first.
 * Strongholds stay on their own track (one at a time, never while
 * invulnerable).
 */

const state = require('hcState');
const {
    siegeOpLevel,
    strongholdSiegeLevel,
    scoreTarget,
    checkForNap,
    roomDenialLaunchOk,
    countActiveSieges,
    empireDistance,
    SIEGE_RING,
    minEmpireDist,
    allowSiegeStretch,
    siegeLaunchAllowed,
    isSiegeCounted,
    isFreshSpawn,
    isSectorCrushRoom,
    crushSkipsCooldown,
    getPriority,
} = require('hcUtils');
const {setTarget, stampOperationCooldown, promoteToRoomDenial} = require('hcTargets');
const {notifySiegeLaunch} = require('module.notifications');
const {getOpsPauseReason} = require('hcReadiness');
const {
    siegeAffordable,
    getSiegeGateReason,
    resetSiegeGateReason,
    noteSiegeGateReason,
    getCombatBoostStocks
} = require('hcSiegeBoost');

const SKIP_LOG_INTERVAL = 500;

function logPlanSkip(reason) {
    state.lastPlanSkip = reason;
    if ((state.lastPlanSkipTick || 0) + SKIP_LOG_INTERVAL > Game.time) return;
    state.lastPlanSkipTick = Game.time;
    log.a(`No new operations — ${reason}.`, 'HIGH COMMAND: ');
}

function clearPlanSkip() {
    state.lastPlanSkip = null;
}

function collectWarCandidates(idx, warTargetUsers) {
    const byOwner = {};
    let total = 0;
    const ct = Game.time;
    for (const user of warTargetUsers) {
        const rooms = idx.byOwner[user];
        if (!rooms) continue;
        const list = [];
        for (let i = 0; i < rooms.length; i++) {
            const r = rooms[i];
            if (!r || !r.name || Memory.targetRooms[r.name]) continue;
            if (!r.owner || r.sk) continue;
            if (FRIENDLIES.includes(r.owner)) continue;
            if (Memory.nonCombatRooms && Memory.nonCombatRooms.includes(r.name)) continue;
            if (checkForNap(r.owner)) continue;
            if (!crushSkipsCooldown(r, r.name) && (r.lastOperation || 0) + ATTACK_COOLDOWN >= ct) continue;
            list.push(r);
        }
        if (list.length) {
            byOwner[user] = list;
            total += list.length;
        }
    }
    return {byOwner, total};
}

function roomHasRemote(roomName, owner) {
    const exits = Game.map.describeExits(roomName);
    if (!exits) return false;
    const neighbors = Object.values(exits);
    for (let i = 0; i < neighbors.length; i++) {
        const intel = INTEL[neighbors[i]];
        if (!intel || !intel.owner) return true;
        if (intel.owner === owner) continue;
    }
    return false;
}

function pickMissionForUser(rooms, opts) {
    const {siegeCooldown, allowSiege, allowOccupy, allowDenial} = opts;
    const ct = Game.time;

    let bestSiege = null;
    let bestSiegeScore = Infinity;
    let bestNaked = null;
    let bestNakedScore = Infinity;
    let bestDenial = null;
    let bestDenialScore = Infinity;

    for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        const dist = empireDistance(r.name);
        if (opts.maxDist != null && dist > opts.maxDist) continue;
        if (opts.minDist != null && dist <= opts.minDist) continue;
        const noDirect = NO_DIRECT_ATTACKS.includes(r.owner);
        const safe = !(r.safemode > ct);
        const crushNew = crushSkipsCooldown(r, r.name) && !noDirect && safe;
        const siegeReady = crushNew || (safe && (r.lastSiege || 0) + siegeCooldown < ct);

        if (allowSiege && roomDenialLaunchOk(r) && siegeAffordable(r)) {
            let score = scoreTarget(r.name, 'roomDenial');
            if (crushNew) score -= 200;
            if (score < bestSiegeScore) {
                bestSiegeScore = score;
                bestSiege = r;
            }
        } else if (!r.towers && !noDirect && siegeReady) {
            let score = scoreTarget(r.name, 'guard');
            if (crushNew) score -= 200;
            if (score < bestNakedScore) {
                bestNakedScore = score;
                bestNaked = r;
            }
        }

        if (allowDenial && roomHasRemote(r.name, r.owner)) {
            const score = scoreTarget(r.name, 'remoteDenial');
            if (score < bestDenialScore) {
                bestDenialScore = score;
                bestDenial = r;
            }
        }
    }

    if (bestSiege && allowSiege) {
        return missionPick('roomDenial', bestSiege, siegeOpLevel(bestSiege.towers));
    }
    if (bestNaked && allowOccupy) {
        return missionPick('guard', bestNaked, 1, {camping: crushSkipsCooldown(bestNaked, bestNaked.name)});
    }
    if (bestDenial && allowDenial) {
        return missionPick('remoteDenial', bestDenial, 1);
    }
    return null;
}

function missionPick(type, intel, level, extra) {
    const pick = {type, room: intel.name, level, intel};
    if (extra && extra.camping) pick.camping = true;
    if (isSectorCrushRoom(intel, intel.name)) pick.sectorCrush = true;
    if (pick.sectorCrush && type === 'guard') pick.camping = true;
    return pick;
}

function applyMission(pick) {
    if (!pick) return;
    setTarget(pick.room, pick.type, pick.level, true, {
        camping: pick.camping,
        sectorCrush: pick.sectorCrush,
    });
}

function removeCandidate(rooms, roomName) {
    for (let i = 0; i < rooms.length; i++) {
        if (rooms[i] && rooms[i].name === roomName) {
            rooms.splice(i, 1);
            return;
        }
    }
}

function flattenCandidates(candidates) {
    const rooms = [];
    for (const user in candidates.byOwner) {
        const list = candidates.byOwner[user];
        for (let i = 0; i < list.length; i++) rooms.push(list[i]);
    }
    return rooms;
}

function removeCandidateEverywhere(candidates, rooms, roomName) {
    removeCandidate(rooms, roomName);
    for (const user in candidates.byOwner) {
        removeCandidate(candidates.byOwner[user], roomName);
    }
}

function crushOpBlocks(roomName) {
    const op = Memory.targetRooms && Memory.targetRooms[roomName];
    if (!op) return false;
    if (op.manual) return true;
    return op.type !== 'scout';
}

function pickSectorCrushMission(intel) {
    if (!intel || !intel.name) return null;
    const towers = intel.towers || 0;
    const safe = intel.safemode > Game.time;

    if (towers) {
        if (safe) return null;
        if (roomDenialLaunchOk(intel) && siegeAffordable(intel)) {
            return {type: 'roomDenial', level: siegeOpLevel(towers)};
        }
        // Towers we cannot siege yet — do not send a naked occupy into them.
        return null;
    }

    // Safemode does not protect creeps. Camp and strip the garrison until it drops.
    return {type: 'guard', level: 1, camping: true};
}

function makeSiegeSlotForSector() {
    const limit = state.SIEGE_LIMIT || 0;
    const nonSector = [];
    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op || op.manual || !isSiegeCounted(op)) continue;
        if (op.sectorCrush) continue;
        nonSector.push({key, op, dist: empireDistance(key)});
    }
    if (limit > 0 && nonSector.length < limit) return;
    if (!nonSector.length) return;
    nonSector.sort((a, b) => b.dist - a.dist);
    const s = nonSector[0];
    log.a(`Canceling roomDenial in ${roomLink(s.key)} — yielding siege slot to sector crush.`, 'HIGH COMMAND: ');
    stampOperationCooldown(s.key, s.op);
    delete Memory.targetRooms[s.key];
}

function applySectorCrush(intel, mission) {
    if (!intel || !intel.name || !mission) return false;
    const roomName = intel.name;
    const existing = Memory.targetRooms && Memory.targetRooms[roomName];
    if (existing && crushOpBlocks(roomName)
        && !(existing.sectorCrush && existing.type === 'guard' && mission.type === 'roomDenial')) {
        return false;
    }
    if (mission.type === 'roomDenial') {
        makeSiegeSlotForSector();
        if (existing && existing.type === 'scout') {
            promoteToRoomDenial(roomName);
            existing.sectorCrush = true;
            existing.camping = undefined;
        } else if (existing && existing.type === 'guard') {
            promoteToRoomDenial(roomName);
            existing.sectorCrush = true;
        } else {
            setTarget(roomName, 'roomDenial', mission.level, true, {sectorCrush: true});
        }
        return true;
    }
    if (existing && existing.type === 'scout') {
        existing.type = 'guard';
        existing.level = mission.level || 1;
        existing.camping = true;
        existing.sectorCrush = true;
        existing.tick = Game.time;
        existing.priority = getPriority(roomName, 'guard');
        log.a(`Scout in ${roomLink(roomName)} converted to camping guard [sector crush].`, 'HIGH COMMAND: ');
        return true;
    }
    setTarget(roomName, 'guard', mission.level || 1, true, {sectorCrush: true, camping: true});
    return true;
}

function openSectorCrush(intel) {
    const mission = pickSectorCrushMission(intel);
    if (!mission) return false;
    return applySectorCrush(intel, mission);
}

function planSectorCrush(idx) {
    if (typeof HOLD_SECTOR === 'undefined' || !HOLD_SECTOR) return 0;
    if (!OFFENSIVE_OPERATIONS) return 0;
    if (!state.ALLOW_NEW_OPS) return 0;

    const byOwner = (idx && idx.byOwner) || {};
    const rooms = [];
    for (const owner in byOwner) {
        const list = byOwner[owner];
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            const r = list[i];
            if (!r || !r.name || !r.owner || r.owner !== owner) continue;
            if (Memory.nonCombatRooms && Memory.nonCombatRooms.includes(r.name)) continue;
            if (!isSectorCrushRoom(r, r.name)) continue;
            if (crushOpBlocks(r.name)
                && !(Memory.targetRooms[r.name]
                    && Memory.targetRooms[r.name].sectorCrush
                    && Memory.targetRooms[r.name].type === 'guard'
                    && (r.towers || 0) >= 1)) continue;
            rooms.push(r);
        }
    }
    if (!rooms.length) return 0;

    rooms.sort((a, b) => {
        const af = isFreshSpawn(a) ? 0 : 1;
        const bf = isFreshSpawn(b) ? 0 : 1;
        if (af !== bf) return af - bf;
        return scoreTarget(a.name, 'guard') - scoreTarget(b.name, 'guard');
    });

    let planned = 0;
    for (let i = 0; i < rooms.length; i++) {
        if (openSectorCrush(rooms[i])) planned++;
    }
    return planned;
}

function tryOpenSectorCrush(roomName) {
    if (!roomName) return false;
    if (typeof HOLD_SECTOR === 'undefined' || !HOLD_SECTOR) return false;
    if (!OFFENSIVE_OPERATIONS) return false;
    if (state && state.ALLOW_NEW_OPS === false) return false;
    if (Memory.nonCombatRooms && Memory.nonCombatRooms.includes(roomName)) return false;
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    if (!intel) return false;
    if (!intel.name) intel.name = roomName;
    if (!isSectorCrushRoom(intel, roomName)) return false;
    if (crushOpBlocks(roomName)
        && !(Memory.targetRooms[roomName]
            && Memory.targetRooms[roomName].sectorCrush
            && Memory.targetRooms[roomName].type === 'guard'
            && (intel.towers || 0) >= 1)) {
        return false;
    }
    return openSectorCrush(intel);
}

function canLaunchNewRoomDenial(intel) {
    if (!intel) return false;
    const sector = isSectorCrushRoom(intel, intel.name);
    if (!sector && countActiveSieges() >= (state.SIEGE_LIMIT || 0)) return false;
    if (sector) {
        if (!roomDenialLaunchOk(intel)) return false;
        return siegeAffordable(intel);
    }
    if (!siegeLaunchAllowed(intel)) return false;
    return siegeAffordable(intel);
}

function militaryOperations() {
    if (MANUAL_OPERATIONS.length) {
        for (const op of MANUAL_OPERATIONS) {
            if (!Memory.targetRooms[op.room]) {
                Memory.targetRooms[op.room] = {
                    tick: Game.time,
                    type: op.type || 'guard',
                    level: op.level || 1,
                    priority: op.priority || PRIORITIES.high,
                    waveLimit: MAX_LEVEL,
                    manual: true
                };
                if ((op.type || 'guard') === 'roomDenial') notifySiegeLaunch(op.room);
            }
        }
        for (const key in Memory.targetRooms) {
            if (Memory.targetRooms[key].manual && !MANUAL_OPERATIONS.find(o => o.room === key)) {
                delete Memory.targetRooms[key];
            }
        }
    }

    const idx = global.getIntelIndexes ? global.getIntelIndexes() : {byOwner: {}, strongholdActive: new Set()};

    const warTargetUsers = new Set();
    for (let i = 0; i < WAR_TARGETS.length; i++) {
        const t = WAR_TARGETS[i];
        if (t && t.user) warTargetUsers.add(t.user);
    }

    let activeStrongholds = 0;
    let activeNonSiege = 0;
    let activeSiege = 0;
    let activeRemoteDenials = 0;
    const ownersWithNonSiege = new Set();

    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op) continue;
        if (op.sectorCrush) continue;
        if (op.type === 'stronghold') activeStrongholds++;
        else if (isSiegeCounted(op)) activeSiege++;
        else {
            activeNonSiege++;
            if (op.type === 'remoteDenial') activeRemoteDenials++;
            if (INTEL[key] && INTEL[key].owner) ownersWithNonSiege.add(INTEL[key].owner);
        }
    }

    if (!state.ALLOW_NEW_OPS) {
        const readiness = state.EMPIRE_READINESS;
        if (readiness && readiness.canLaunchOps) {
            logPlanSkip(getOpsPauseReason(readiness) || 'cpu hold');
        }
        return;
    }
    if (!state.OFFENSIVE_ALLOWED && state.OPERATION_LIMIT <= 0) return;

    if (state.OPERATION_LIMIT > 0 && activeStrongholds < 1) {
        let best = null;
        let bestScore = Infinity;
        for (const rName of (idx.strongholdActive || [])) {
            const r = INTEL[rName];
            if (!r || !r.name || Memory.targetRooms[r.name]) continue;
            if (!r.invaderCore || r.invaderCore <= Game.time) continue;
            if (r.invaderCoreInvuln && r.invaderCoreInvuln > Game.time) continue;
            if (!strongholdSiegeLevel(r.towers) || !myRoomInSectorCheck(r.name)) continue;
            if ((r.lastOperation || 0) + ATTACK_COOLDOWN >= Game.time) continue;

            const score = scoreTarget(r.name, 'stronghold');
            if (score < bestScore) {
                bestScore = score;
                best = r;
            }
        }
        if (best) {
            setTarget(best.name, 'stronghold', 1);
            clearPlanSkip();
        }
    }

    const crushed = planSectorCrush(idx);
    if (crushed) clearPlanSkip();

    if (!OFFENSIVE_OPERATIONS || !state.OFFENSIVE_ALLOWED) {
        // Config-off is intentional (harass-only shards). Only log a hold when
        // offense is enabled but readiness/budget blocked it.
        if (OFFENSIVE_OPERATIONS && !crushed) {
            const readiness = state.EMPIRE_READINESS;
            const note = readiness && readiness.empireCritical
                ? 'empire critical'
                : (readiness && readiness.warBudget < 0 ? `budget ${Math.round(readiness.warBudget)}` : 'offense held');
            logPlanSkip(note);
        }
        return;
    }

    const candidates = collectWarCandidates(idx, warTargetUsers);

    if (!candidates.total) {
        if (!crushed) {
            if (!warTargetUsers.size) logPlanSkip('no war targets');
            else logPlanSkip('no eligible rooms (cooldown or filtered)');
        }
        return;
    }

    const atCapacity = activeSiege >= state.SIEGE_LIMIT && activeNonSiege >= state.OPERATION_LIMIT;
    if (atCapacity) return;

    const harassPool = idx.harassRemotes ? idx.harassRemotes.size : 0;
    const harassCoversRemotes = HARASSMENT_OPERATIONS && harassPool > 0;
    const maxRemoteDenial = HARASSMENT_OPERATIONS
        ? (REMOTE_DENIAL_MAX_WITH_HARASS || 1)
        : Math.min(REMOTE_DENIAL_MAX_WITHOUT_HARASS || 3, state.OPERATION_LIMIT);
    const siegeCooldown = ATTACK_COOLDOWN;

    const orderedUsers = [];
    const distByUser = {};
    for (let i = 0; i < WAR_TARGETS.length; i++) {
        const t = WAR_TARGETS[i];
        if (!t || !t.user) continue;
        orderedUsers.push(t);
        distByUser[t.user] = minEmpireDist(t.user);
    }
    orderedUsers.sort((a, b) => (distByUser[a.user] || Infinity) - (distByUser[b.user] || Infinity));

    let planned = 0;
    let considered = 0;
    resetSiegeGateReason();

    if (activeSiege < state.SIEGE_LIMIT) {
        const rooms = flattenCandidates(candidates);
        if (rooms.length) {
            considered++;
            const dMin = minEmpireDist(warTargetUsers);
            const ringMax = Number.isFinite(dMin) ? dMin + SIEGE_RING : undefined;
            while (activeSiege < state.SIEGE_LIMIT) {
                const pick = pickMissionForUser(rooms, {
                    siegeCooldown,
                    allowSiege: true,
                    allowOccupy: false,
                    allowDenial: false,
                    maxDist: ringMax,
                });
                if (pick) {
                    applyMission(pick);
                    removeCandidateEverywhere(candidates, rooms, pick.room);
                    planned++;
                    activeSiege++;
                    continue;
                }
                if (!allowSiegeStretch(warTargetUsers, dMin)) break;
                const stocks = getCombatBoostStocks();
                if (!stocks.stockpile) {
                    noteSiegeGateReason(stocks.stockpileReason || 'no combat stockpile');
                    break;
                }
                const stretch = pickMissionForUser(rooms, {
                    siegeCooldown,
                    allowSiege: true,
                    allowOccupy: false,
                    allowDenial: false,
                    minDist: ringMax,
                });
                if (!stretch) break;
                applyMission(stretch);
                removeCandidateEverywhere(candidates, rooms, stretch.room);
                planned++;
                activeSiege++;
                break;
            }
        }
    }

    const allowOccupy = () => activeNonSiege < state.OPERATION_LIMIT;
    const allowDenial = () => !harassCoversRemotes
        && activeRemoteDenials < maxRemoteDenial
        && activeNonSiege < state.OPERATION_LIMIT;

    const planNonSiegeForUser = (user) => {
        if (ownersWithNonSiege.has(user)) return;
        if (!allowOccupy() && !allowDenial()) return;
        const rooms = candidates.byOwner[user];
        if (!rooms) return;
        considered++;
        const pick = pickMissionForUser(rooms, {
            siegeCooldown,
            allowSiege: false,
            allowOccupy: allowOccupy(),
            allowDenial: allowDenial(),
        });
        if (!pick) return;
        applyMission(pick);
        removeCandidate(rooms, pick.room);
        planned++;
        ownersWithNonSiege.add(user);
        activeNonSiege++;
        if (pick.type === 'remoteDenial') activeRemoteDenials++;
    };

    for (let i = 0; i < orderedUsers.length; i++) {
        if (!allowOccupy() && !allowDenial()) break;
        planNonSiegeForUser(orderedUsers[i].user);
    }

    if (planned || crushed) {
        clearPlanSkip();
        return;
    }
    if (considered) logPlanSkip(getSiegeGateReason() || 'no matching mission (siege/occupy/remotes)');
}

module.exports = {
    militaryOperations,
    canLaunchNewRoomDenial,
    tryOpenSectorCrush,
};
