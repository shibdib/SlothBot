/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Military operation planning and target selection.
 *
 * Memory._campaign (hcCampaign) is the attack roster: one user + highway
 * sector until that cell is clear. Diplomacy still ranks WAR_TARGETS; this
 * planner does not loop that list.
 *
 * holdSector campaigns reuse planSectorCrush (camping occupy / roomDenial
 * in a sector we already occupy). War campaigns open one focus room
 * (siege > occupy > remoteDenial). The strip window is a remoteDenial op;
 * that op's spawn picks a per-remote pressure mode (decon, raid, camp, or
 * claim) from intel. Strongholds stay on their own track.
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
    siegeLaunchAllowed,
    isSiegeCounted,
    isFreshSpawn,
    isSectorCrushRoom,
    crushSkipsCooldown,
    getPriority,
} = require('hcUtils');
const {setTarget, stampOperationCooldown, promoteToRoomDenial} = require('hcTargets');
const {notifySiegeLaunch} = require('module.notifications');
const {refreshCampaign} = require('hcCampaign');
const siegePause = require('siegePause');
const {getOpsPauseReason} = require('hcReadiness');
const {
    siegeAffordable,
    getSiegeGateReason,
    resetSiegeGateReason,
} = require('hcSiegeBoost');

const SKIP_LOG_INTERVAL = 500;
const CAMPAIGN_STRIP_TICKS = 800;

function logPlanSkip(reason) {
    state.lastPlanSkip = reason;
    if ((state.lastPlanSkipTick || 0) + SKIP_LOG_INTERVAL > Game.time) return;
    state.lastPlanSkipTick = Game.time;
    log.a(`No new operations — ${reason}.`, 'HIGH COMMAND: ');
}

function clearPlanSkip() {
    state.lastPlanSkip = null;
}

function collectWarCandidates(idx, warTargetUsers, campaign) {
    const byOwner = {};
    let total = 0;
    const ct = Game.time;
    const campaignSector = campaign && campaign.sector;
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
            if (campaignSector && typeof getSectorKey === 'function'
                && getSectorKey(r.name) !== campaignSector) continue;
            if (!crushSkipsCooldown(r, r.name) && !campaignSector
                && (r.lastOperation || 0) + ATTACK_COOLDOWN >= ct) continue;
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
    // Exits are stable; use the shared roomExits cache when available.
    const exits = typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
    if (!exits) return false;
    const neighbors = Object.values(exits);
    for (let i = 0; i < neighbors.length; i++) {
        const name = neighbors[i];
        const intel = INTEL[name];
        // Unknown rooms still count; scouts fill the intel in later.
        if (!intel) return true;
        if (intel.owner) continue;
        // Remote pressure skips these, so a denial op here would never spawn.
        if (intel.sk || intel.isHighway || intel.towers || intel.sources === 0) continue;
        if (typeof isSourceKeeperRoomName === 'function' && isSourceKeeperRoomName(name)) continue;
        if (typeof isSectorCenterRoomName === 'function' && isSectorCenterRoomName(name)) continue;
        return true;
    }
    return false;
}

// Auto-pick low-tower only for one-tower rooms; zero-tower rooms keep the guard path.
function lowTowerPickable(r) {
    if (!r || (r.towers || 0) !== 1) return false;
    try {
        const lt = require('siegeLowTower');
        return !!(lt.eligible(r, r.name) && lt.capOk(r.name));
    } catch (e) {
        return false;
    }
}

function pickMissionForUser(rooms, opts) {
    const {siegeCooldown, allowSiege, allowOccupy, allowDenial} = opts;
    const ct = Game.time;

    let bestSiege = null;
    let bestSiegeScore = Infinity;
    let bestSiegeLow = false;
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

        const lowTowerPick = lowTowerPickable(r);
        if ((allowSiege || lowTowerPick) && (r.towers || 0) > 0 && roomDenialLaunchOk(r) && siegeAffordable(r)) {
            let score = scoreTarget(r.name, 'roomDenial');
            if (crushNew) score -= 200;
            if (score < bestSiegeScore) {
                bestSiegeScore = score;
                bestSiege = r;
                bestSiegeLow = lowTowerPick;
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

    if (bestSiege && (allowSiege || bestSiegeLow)) {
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

function planSectorCrush(idx, campaign) {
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
            if (campaign) {
                if (campaign.user && r.owner !== campaign.user) continue;
                if (campaign.sector && typeof getSectorKey === 'function'
                    && getSectorKey(r.name) !== campaign.sector) continue;
            }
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
    if (energyGovHeld()) return false;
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

function energyGovHeld() {
    const readiness = state && state.EMPIRE_READINESS;
    if (readiness && readiness.energyGov === 0) return true;
    if (readiness && readiness.energyGov === 1) return false;
    try {
        return !require('module.energyGovernor').discretionarySpendAllowed();
    } catch (e) {
        return true;
    }
}

function canLaunchNewRoomDenial(intel) {
    if (!intel) return false;
    if (energyGovHeld()) return false;
    const sector = isSectorCrushRoom(intel, intel.name);
    // Match the planner: sector crush does not consume a war-siege slot.
    // Counting it here left a campaign scout unable to promote.
    let lowTower = false;
    try {
        const lt = require('siegeLowTower');
        lowTower = lt.eligible(intel, intel.name);
        if (lowTower && !lt.capOk(intel.name)) return false;
    } catch (e) {
        lowTower = false;
    }
    if (!sector && !lowTower && countActiveSieges(true) >= (state.SIEGE_LIMIT || 0)) return false;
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
            if ((op.type || 'guard') === 'roomDenial' && !siegePause.siegesEnabled()) { siegePause.notePaused(op.room, 'manual roomDenial'); continue; }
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
    const campaign = refreshCampaign(idx);

    let activeStrongholds = 0;
    let activeNonSiege = 0;
    let activeSiege = 0;
    let activeRemoteDenials = 0;

    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op) continue;
        if (op.sectorCrush) continue;
        if (op.type === 'stronghold') activeStrongholds++;
        else if (isSiegeCounted(op)) activeSiege++;
        else {
            activeNonSiege++;
            if (op.type === 'remoteDenial') activeRemoteDenials++;
        }
    }

    if (!state.ALLOW_NEW_OPS) {
        const readiness = state.EMPIRE_READINESS;
        if (readiness && readiness.canLaunchOps) {
            logPlanSkip(getOpsPauseReason(readiness) || 'cpu hold');
        }
        return;
    }
    // Strongholds and sector crush run before the OFFENSIVE_ALLOWED return.
    // The energy hold has to stop them here without zeroing siege limits,
    // or manageMilitary would trim a fight that is already underway.
    if (energyGovHeld()) {
        logPlanSkip('energy governor');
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
            if (r.denialUntil > Game.time) continue;
            try {
                if (require('playerIntel').blocked(r.name, r.owner, r, Game.time)) continue;
            } catch (e) { /* intel optional */
            }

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

    const crushed = campaign && campaign.reason === 'holdSector' ? planSectorCrush(idx, campaign) : 0;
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

    if (campaign && campaign.reason === 'holdSector') {
        clearPlanSkip();
        return;
    }

    if (!campaign) {
        logPlanSkip('no campaign');
        return;
    }

    const atCapacity = activeSiege >= state.SIEGE_LIMIT && activeNonSiege >= state.OPERATION_LIMIT;
    if (atCapacity) return;

    const focus = campaign.focus;
    if (!focus) {
        logPlanSkip('campaign has no focus');
        return;
    }

    const existing = Memory.targetRooms[focus];
    if (existing) {
        if (existing.type === 'remoteDenial'
            && !(existing.dDay && existing.dDay > Game.time)
            && (!campaign.stripUntil || Game.time >= campaign.stripUntil)) {
            delete Memory.targetRooms[focus];
            campaign.stripUntil = undefined;
        } else {
            clearPlanSkip();
            return;
        }
    }

    const candidates = collectWarCandidates(idx, new Set([campaign.user]), campaign);
    const rooms = (candidates.byOwner[campaign.user] || []).filter(r => r.name === focus);
    if (!rooms.length) {
        logPlanSkip('no eligible campaign room (cooldown or filtered)');
        return;
    }

    const harassPool = idx.harassRemotes ? idx.harassRemotes.size : 0;
    const harassCoversRemotes = HARASSMENT_OPERATIONS && harassPool > 0;
    const maxRemoteDenial = HARASSMENT_OPERATIONS
        ? (REMOTE_DENIAL_MAX_WITH_HARASS || 1)
        : Math.min(REMOTE_DENIAL_MAX_WITHOUT_HARASS || 3, state.OPERATION_LIMIT);
    const allowDenial = !harassCoversRemotes
        && activeRemoteDenials < maxRemoteDenial
        && activeNonSiege < state.OPERATION_LIMIT;

    const focusIntel = rooms[0];
    if (campaign.stripped !== focus
        && allowDenial
        && focusIntel.towers
        && roomHasRemote(focus, campaign.user)) {
        applyMission(missionPick('remoteDenial', focusIntel, 1));
        campaign.stripped = focus;
        campaign.stripUntil = Game.time + CAMPAIGN_STRIP_TICKS;
        clearPlanSkip();
        return;
    }

    resetSiegeGateReason();
    const pick = pickMissionForUser(rooms, {
        siegeCooldown: ATTACK_COOLDOWN,
        allowSiege: activeSiege < state.SIEGE_LIMIT,
        allowOccupy: activeNonSiege < state.OPERATION_LIMIT,
        allowDenial,
    });
    if (pick) {
        applyMission(pick);
        clearPlanSkip();
        return;
    }
    logPlanSkip(getSiegeGateReason() || 'no matching mission (siege/occupy/remotes)');
}

module.exports = {
    militaryOperations,
    canLaunchNewRoomDenial,
    tryOpenSectorCrush,
    roomHasRemote,
};
