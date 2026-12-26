/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Active military target lifecycle management.
 */

const state = require('hcState');
const {
    intelOwner,
    checkForNap,
    empireDistance,
    SIEGE_RING,
    minEmpireDist,
    warTargetUserSet,
    keepOffensiveOp,
    isSiegeCounted,
    isSectorCrushOp,
    isCampaignTarget,
} = require('hcUtils');
const {stampOperationCooldown, strongholdAttacksEnabled} = require('hcTargets');
const {notifySiegeEnd} = require('module.notifications');
const {tryOffensiveNuke, offensiveNukePossible, beginNukeFollowUp, hasPendingNuke} = require('hcNukes');
const offensiveGate = require('offensiveGate');
const {tryQueueClaimMission} = require('module.expansion');
const siegePause = require('siegePause');

function abortPhrase(why, outcome) {
    const delay = outcome && outcome.delay;
    if (why === 'body') return `body generation failed 20 times. Backoff ${delay}.`;
    if (why === 'stall') return `no wave in 3000 ticks. Backoff ${delay}.`;
    const losses = outcome && outcome.losses || 0;
    return `${losses} losses and no wave landed. Backoff ${delay}.`;
}

// Soft cancels (no intel, not a threat, stale, too many ops) used to
// delete the target while a wave was still boosting at home. A stall,
// body, or loss timeout still aborts, and says so.
function keepFormingTarget(key, why) {
    let forming = false;
    try {
        forming = require('spawnOperations').hasUncommittedWaitForWave(key);
    } catch (e) {
        forming = false;
    }
    const gate = require('module.boostClaim').abortFormingTarget(why || '', forming);
    if (gate === 'keep') {
        const target = Memory.targetRooms && Memory.targetRooms[key];
        if (target && target._formKeep !== Game.time) {
            target._formKeep = Game.time;
            log.a(`Keeping ${target.type || 'operation'} in ${roomLink(key)} — a wave is still forming.`, 'HIGH COMMAND: ');
        }
        return true;
    }
    if (gate === 'abort') {
        log.a(`Aborting forming wave in ${roomLink(key)}.`, 'HIGH COMMAND: ');
    }
    // A sealed squad is no longer "forming", so a soft cancel used to delete
    // the target under it. Body, stall, and loss timeouts still remove it.
    if (why === 'body' || why === 'stall' || why === 'losses') return false;
    if (hasCommittedSquad(key)) {
        const target = Memory.targetRooms && Memory.targetRooms[key];
        if (target && target._liveKeep !== Game.time) {
            target._liveKeep = Game.time;
            log.a(`Keeping ${target.type || 'operation'} in ${roomLink(key)} — a committed squad is still out.`, 'HIGH COMMAND: ');
        }
        return true;
    }
    return false;
}

function hasCommittedSquad(key) {
    if (!key || typeof Game === 'undefined' || !Game.creeps) return false;
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            if (!c || !c.my || !c.memory || c.memory.destination !== key) continue;
            const op = c.memory.operation;
            if (op !== 'roomDenial' && op !== 'stronghold') continue;
            if (c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed)) return true;
        }
        return false;
    }
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c || !c.my || !c.memory || c.memory.destination !== key) continue;
        const op = c.memory.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') continue;
        if (c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed)) return true;
    }
    return false;
}

// Stop the current unboosted bodies through the role's existing recycle
// path. Merely unstamping the op would otherwise let those same unboosted
// bodies continue as though they were the stronger replacement wave.
function retireLowTowerWave(key) {
    const retire = (c) => {
        if (!c || !c.my || !c.memory || c.memory.destination !== key || c.memory.operation !== 'roomDenial') return;
        c.memory.recycleAsk = Game.time;
        c.memory.recycleDissolve = 1;
        if (c.memory.misc) c.memory.misc.ltTransitReleased = 1;
    };
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    if (list) {
        for (let i = 0; i < list.length; i++) retire(list[i]);
        return;
    }
    if (typeof Game === 'undefined' || !Game.creeps) return;
    for (const name in Game.creeps) retire(Game.creeps[name]);
}

function dropSiegeQueue(key) {
    try {
        const queue = require('spawnQueue');
        queue.clearOpQueueRole('longbowSquad', key, 'roomDenial');
        queue.clearOpQueueRole('longbow', key, 'roomDenial');
        queue.clearOpQueueRole('siegeDuo', key, 'roomDenial');
        queue.clearOpQueueRole('longbowSquad', key, 'stronghold');
        queue.clearOpQueueRole('longbow', key, 'stronghold');
    } catch (e) { /* queue optional at boot */
    }
}

function lowTowerApplies(op, key) {
    try {
        return !!require('siegeLowTower').applies(op, typeof INTEL !== 'undefined' ? INTEL[key] : null, key);
    } catch (e) {
        return false;
    }
}

// Abort actions for a stamped low-tower op. siegeLowTower.sweep only reports
// {key, why}; the queue drop and backoff live here with the other aborts.
function abortLowTowerOp(key, why) {
    const target = Memory.targetRooms && Memory.targetRooms[key];
    if (!target) return;
    let intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
    if (!intel && typeof INTEL !== 'undefined') intel = INTEL[key] = {name: key};
    const outcome = offensiveGate.applyDenialBackoff(
        intel,
        Game.time,
        target.routeLosses || 0,
        target.waves || 0
    );
    offensiveGate.tagDenialWhy(intel, why);
    try {
        require('playerIntel').noteStruggle(
            key,
            intel && intelOwner(intel),
            why,
            target.routeLosses || 0,
            Game.time,
            intel
        );
    } catch (e) { /* intel optional */
    }
    if (!Memory._denial) Memory._denial = {};
    Memory._denial[key] = {u: outcome.until, l: outcome.losses, w: outcome.waves, s: outcome.delay};
    // A sweep-confirmed abort releases any held low-tower transit. The
    // op is deleted below, so squadEngine/role stop treating the wave
    // as in transit and retireOrphan owns the bodies.
    retireLowTowerWave(key);
    target.transitReleased = 1;
    stampOperationCooldown(key, target, true);
    dropSiegeQueue(key);
    try {
        require('siegeReserve').clearHold(key);
    } catch (e) { /* reservation optional */
    }
    try {
        require('siegeLog').noteAbort(key, 'roomDenial', why);
    } catch (e) { /* recorder optional */
    }
    log.a(`Canceling low-tower roomDenial in ${roomLink(key)} — ${why}. Backoff ${outcome.delay}.`, 'HIGH COMMAND: ');
    notifySiegeEnd(key, 'NO_WAVE', target);
    delete Memory.targetRooms[key];
}

function escalateLowTowerOp(key, why) {
    const target = Memory.targetRooms && Memory.targetRooms[key];
    if (!target) return;
    retireLowTowerWave(key);
    // Stronger tier takes over: unstamp the low-tower op and keep it as a
    // boosted roomDenial. No backoff and no delete: the failure was the
    // unboosted tier's, not the target's. Spawn assigns the boost tier.
    target.lowTower = undefined;
    target.boostTier = undefined;
    target.lowTowerStrike = undefined;
    target.lowTowerClean = undefined;
    target.lowTowerLatched = undefined;
    target.transitReleased = undefined;
    try {
        const lt = require('siegeLowTower');
        if (!target.manual && target.waveLimit === lt.LOWTOWER_WAVE_LIMIT) target.waveLimit = undefined;
    } catch (e) { /* keep the stamped limit if the module is unavailable */ }
    dropSiegeQueue(key);
    try {
        require('siegeReserve').clearHold(key);
    } catch (e) { /* reservation optional */ }
    log.a(`Escalating low-tower roomDenial in ${roomLink(key)} to boosted tier — ${why}.`, 'HIGH COMMAND: ');
}

function sweepLowTower() {
    let aborts = null;
    let lt = null;
    try {
        lt = require('siegeLowTower');
        if (!lt.enabled()) return;
        aborts = lt.sweep(Game.time, {
            strongerTierAvailable: siegePause.siegesEnabled(),
        });
    } catch (e) {
        return;
    }
    if (!aborts || !aborts.length) return;
    for (let i = 0; i < aborts.length; i++) {
        const key = aborts[i].key;
        const why = aborts[i].why;
        const target = Memory.targetRooms && Memory.targetRooms[key];
        if (!target) continue;
        const intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
        // siegeLowTower.sweep made the single handoff decision with the
        // current stronger-tier availability. Act on that verdict verbatim;
        // transient holds and stale reads never reach this loop.
        const verdict = aborts[i].verdict || '';
        if (verdict === 'escalate:' + why) {
            escalateLowTowerOp(key, why);
            continue;
        }
        if (verdict !== 'abort:' + why) continue;
        abortLowTowerOp(key, why);
    }
}

const NODE_DENIAL_STALE_MULTI = 3;

function manageNodeDenials() {
    if (!Memory.auxiliaryTargets) return;
    const warTargetUsers = warTargetUserSet();
    for (const key in Memory.auxiliaryTargets) {
        const op = Memory.auxiliaryTargets[key];
        if (!op || op.type !== 'nodeDenial') continue;
        const intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
        const owner = intel ? intelOwner(intel) : '';
        const lastKill = op.lastEnemyKilled && op.lastEnemyKilled.deathTime;
        const lastActivity = Math.max(op.tick || 0, lastKill || 0, op.lastWave || 0);
        let reason = null;
        if (lastActivity + CREEP_LIFE_TIME * NODE_DENIAL_STALE_MULTI < Game.time) reason = 'stale';
        else if (owner && FRIENDLIES.includes(owner)) reason = 'friendly room';
        else if (owner && owner === MY_USERNAME) reason = 'our own room';
        else if (owner && checkForNap(owner)) reason = 'allied/NAP room';
        else if (owner && !keepOffensiveOp(owner, key, warTargetUsers)) reason = `${owner} no longer a threat`;
        if (!reason) continue;
        log.a(`Canceling nodeDenial in ${roomLink(key)} — ${reason}.`, 'HIGH COMMAND: ');
        delete Memory.auxiliaryTargets[key];
    }
}

function manageMilitary() {
    manageNodeDenials();
    if (!strongholdAttacksEnabled() && Memory.auxiliaryTargets) {
        for (const k in Memory.auxiliaryTargets) {
            const a = Memory.auxiliaryTargets[k];
            if (a && a.type === 'stronghold') {
                log.a(`Canceling aux stronghold in ${roomLink(k)} — stronghold attacks disabled until dojo-tested.`, 'HIGH COMMAND: ');
                dropSiegeQueue(k);
                delete Memory.auxiliaryTargets[k];
            }
        }
    }
    sweepLowTower();
    if (!siegePause.siegesEnabled() && Memory.targetRooms) {
        for (const k in Memory.targetRooms) {
            const t = Memory.targetRooms[k];
            if (!t || t.type !== 'roomDenial') continue;
            if (lowTowerApplies(t, k)) continue;
            siegePause.notePaused(k, 'active roomDenial');
            log.a(`Canceling roomDenial in ${roomLink(k)} — sieges paused until dojo-tested (t473u).`, 'HIGH COMMAND: ');
            dropSiegeQueue(k);
            delete Memory.targetRooms[k];
        }
    }
    if (!Memory.targetRooms || !_.size(Memory.targetRooms)) return;

    const warTargetUsers = warTargetUserSet();

    let activeNonSiege = 0, activeSiege = 0;
    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op) continue;
        if (op.sectorCrush) continue;
        if (isSiegeCounted(op)) activeSiege++;
        else if (!['stronghold', 'nukes'].includes(op.type)) activeNonSiege++;
    }

    const operationLimit = state.OPERATION_LIMIT + 1;

    if (activeSiege > state.SIEGE_LIMIT) {
        activeSiege = trimExcessSieges(activeSiege);
    }
    activeSiege = trimOutsideSiegeRing(activeSiege, warTargetUsers);

    for (const key in Memory.targetRooms) {
        const target = Memory.targetRooms[key];
        if (!target || target.manual) continue;

        let type = target.type;
        let staleMulti = 1;
        const nukePending = hasPendingNuke(target);

        if (!nukePending && (type === 'roomDenial' || type === 'stronghold')) {
            let fails = target.bodyFails || 0;
            try {
                const counted = require('siegeLog').bodyFailCount(key) || 0;
                if (counted > fails) {
                    target.bodyFails = counted;
                    fails = counted;
                }
            } catch (e) { /* recorder optional */
            }
            const why = offensiveGate.siegeAbortReason(target, Game.time, key);
            if (why && keepFormingTarget(key, why)) continue;
            if (why) {
                let intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
                if (!intel && typeof INTEL !== 'undefined') intel = INTEL[key] = {name: key};
                const outcome = offensiveGate.applyDenialBackoff(
                    intel,
                    Game.time,
                    target.routeLosses || 0,
                    target.waves || 0
                );
                offensiveGate.tagDenialWhy(intel, why);
                try {
                    require('playerIntel').noteStruggle(
                        key,
                        intel && intel.owner,
                        why,
                        target.routeLosses || 0,
                        Game.time,
                        intel
                    );
                } catch (e) { /* intel optional */
                }
                if (!Memory._denial) Memory._denial = {};
                Memory._denial[key] = {u: outcome.until, l: outcome.losses, w: outcome.waves, s: outcome.delay};
                try {
                    require('siegeLog').noteAbort(key, type, why);
                } catch (e) { /* recorder optional */
                }
                dropSiegeQueue(key);
                try {
                    require('siegeReserve').clearHold(key);
                } catch (e) { /* reservation optional */
                }
                const owner = intel ? intelOwner(intel) : '';
                let hasRemote = false;
                try {
                    hasRemote = require('hcMilitaryOps').roomHasRemote(key, owner);
                } catch (e) { /* planner optional */
                }
                const phrase = abortPhrase(why, outcome);
                const counted = !target.sectorCrush;
                if (offensiveGate.downgradeStall(why, type, hasRemote)) {
                    target.type = 'remoteDenial';
                    target.boosts = undefined;
                    target.optionalBoosts = undefined;
                    target.tick = Game.time;
                    target.launchTick = undefined;
                    target.bodyFails = undefined;
                    log.a(`Downgrading roomDenial in ${roomLink(key)} to remote denial — ${phrase}`, 'HIGH COMMAND: ');
                    notifySiegeEnd(key, 'NO_WAVE', target);
                    if (counted) {
                        activeSiege--;
                        activeNonSiege++;
                    }
                    continue;
                }
                log.a(`Canceling ${type} in ${roomLink(key)} — ${phrase}`, 'HIGH COMMAND: ');
                stampOperationCooldown(key, target, true);
                if (type === 'roomDenial') {
                    notifySiegeEnd(key, 'NO_WAVE', target);
                    if (counted) activeSiege--;
                }
                delete Memory.targetRooms[key];
                continue;
            }
        }

        if (target.nukeLaunched && type === 'roomDenial' && target.dDay &&
            target.dDay - CREEP_LIFE_TIME <= Game.time) {
            if (beginNukeFollowUp(target)) {
                log.a(`${roomLink(key)} nuke follow-up — forming for impact in ${target.dDay - Game.time} ticks.`, 'HIGH COMMAND: ');
            }
        }

        if (target.dDay && target.dDay <= Game.time) {
            target.dDay = undefined;
            if (target.nukeLaunched && type !== 'roomDenial') {
                target.type = 'scout';
                target.tick = Game.time;
                log.a(`${roomLink(key)} nuke landed — switching to scout.`, 'HIGH COMMAND: ');
                continue;
            }
            if (!target.nukeLaunched && type === 'remoteDenial') {
                target.type = 'scout';
                target.tick = Game.time;
                log.a(`${roomLink(key)} d-day expired — switching to scout.`, 'HIGH COMMAND: ');
                continue;
            }
        }

        switch (type) {
            case 'test':
                continue;

            case 'roomDenial':
                if (target.camping) staleMulti = 9999;
                else staleMulti = 8;

                if (INTEL[key] && FRIENDLIES.includes(intelOwner(INTEL[key]))) {
                    if (keepFormingTarget(key)) continue;
                    log.a(`Canceling roomDenial in ${roomLink(key)} — too many sieges or non-hostile.`, 'HIGH COMMAND: ');
                    stampOperationCooldown(key, target);
                    delete Memory.targetRooms[key];
                    activeSiege--;
                    continue;
                }
                if (!nukePending && INTEL[key]) {
                    const siegeOwner = intelOwner(INTEL[key]);
                    if (siegeOwner && !keepOffensiveOp(siegeOwner, key, warTargetUsers)) {
                        if (keepFormingTarget(key)) continue;
                        log.a(`Canceling roomDenial in ${roomLink(key)} — too many sieges or non-hostile.`, 'HIGH COMMAND: ');
                        stampOperationCooldown(key, target);
                        delete Memory.targetRooms[key];
                        activeSiege--;
                        continue;
                    }
                }
                break;

            case 'harass':
            case 'remoteDenial': {
                if (target.dDay) staleMulti = SAFE_MODE_DURATION;
                if (!nukePending && activeNonSiege > operationLimit) {
                    if (keepFormingTarget(key)) continue;
                    log.a(`Canceling ${type} in ${roomLink(key)} — too many operations.`, 'HIGH COMMAND: ');
                    stampOperationCooldown(key, target);
                    delete Memory.targetRooms[key];
                    activeNonSiege--;
                    continue;
                }
                if (INTEL[key] && FRIENDLIES.includes(intelOwner(INTEL[key]))) {
                    log.a(`Canceling ${type} in ${roomLink(key)} — not a war target.`, 'HIGH COMMAND: ');
                    if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
                    activeNonSiege--;
                    continue;
                }
                // Safemode hold stays until dDay. Missing intel falls through.
                // Keep if still a threat/neighbor even after dropping off WAR_TARGETS.
                const denialHold = nukePending || (target.dDay && target.dDay > Game.time);
                if (!denialHold && INTEL[key]) {
                    const denialOwner = intelOwner(INTEL[key]);
                    if (denialOwner && !keepOffensiveOp(denialOwner, key, warTargetUsers)) {
                        log.a(`Canceling ${type} in ${roomLink(key)} — not a war target.`, 'HIGH COMMAND: ');
                        if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
                        activeNonSiege--;
                        continue;
                    }
                }
                break;
            }

            case 'guard':
                staleMulti *= (target.level + 1);
                if (target.camping || isSectorCrushOp(target, key)) {
                    staleMulti = 9999;
                    const campIntel = INTEL[key];
                    if (campIntel && (!campIntel.owner || FRIENDLIES.includes(campIntel.owner))) {
                        log.a(`Canceling guard in ${roomLink(key)} — room is no longer owned.`, 'HIGH COMMAND: ');
                        notifySiegeEnd(key, 'SUCCESS', target);
                        if (!campIntel.owner) tryQueueClaimMission(key, {fromSiege: true});
                        if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
                        activeNonSiege--;
                        continue;
                    }
                    if (!target.camping && isSectorCrushOp(target, key)) target.camping = true;
                    break;
                }
                if (activeNonSiege > operationLimit) {
                    if (keepFormingTarget(key)) continue;
                    log.a(`Canceling guard in ${roomLink(key)} — too many operations.`, 'HIGH COMMAND: ');
                    stampOperationCooldown(key, target);
                    delete Memory.targetRooms[key];
                    activeNonSiege--;
                    continue;
                }
                // Occupy of an owned room drops when diplomacy moves on. Unowned
                // sit-guards (scout fallback) have no owner and stay until stale.
                if (INTEL[key] && INTEL[key].owner
                    && !FRIENDLIES.includes(INTEL[key].owner)
                    && !keepOffensiveOp(INTEL[key].owner, key, warTargetUsers)) {
                    log.a(`Canceling guard in ${roomLink(key)} — not a war target.`, 'HIGH COMMAND: ');
                    if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
                    activeNonSiege--;
                    continue;
                }
                break;

            case 'stronghold':
                if (!strongholdAttacksEnabled()) {
                    log.a(`Canceling stronghold in ${roomLink(key)} — stronghold attacks disabled until dojo-tested.`, 'HIGH COMMAND: ');
                    dropSiegeQueue(key);
                    delete Memory.targetRooms[key];
                    continue;
                }
                staleMulti = 5;
                if (!INTEL[key] || !INTEL[key].invaderCore || INTEL[key].invaderCore < Game.time) {
                    if (keepFormingTarget(key)) continue;
                    log.a(`Canceling stronghold in ${roomLink(key)} — core gone.`, 'HIGH COMMAND: ');
                    delete Memory.targetRooms[key];
                    continue;
                }
                if (INTEL[key].invaderCoreInvuln && INTEL[key].invaderCoreInvuln > Game.time) {
                    if (keepFormingTarget(key)) continue;
                    log.a(`Canceling stronghold in ${roomLink(key)} — core invulnerable.`, 'HIGH COMMAND: ');
                    delete Memory.targetRooms[key];
                    continue;
                }
                break;

            case 'power':
            case 'poke':
            case 'commodity':
            case 'claimClear':
            case 'score':
            case 'scoreCleaner':
            case 'claim':
                if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
                continue;
        }

        if (_.includes(Memory.nonCombatRooms, key)) {
            if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
            log.a(`Canceling operation in ${roomLink(key)} — manual non-combat room.`, 'HIGH COMMAND: ');
            continue;
        }

        const occupyHold = type === 'guard' && target.camping;

        if (!INTEL[key]) {
            if (Game.rooms[key]) Game.rooms[key].cacheRoomIntel();
            else if (type !== 'scout' && !occupyHold && !nukePending) {
                if (keepFormingTarget(key)) continue;
                log.a(`Canceling operation in ${roomLink(key)} — no intel.`, 'HIGH COMMAND: ');
                delete Memory.targetRooms[key];
                continue;
            }
        }

        const owner = intelOwner(INTEL[key]);

        const staleWindow = CREEP_LIFE_TIME * staleMulti;
        const lastKill = target.lastEnemyKilled;
        const lastKillTime = lastKill && lastKill.deathTime;
        const lastActivity = Math.max(target.tick || 0, lastKillTime || 0, target.lastWave || 0);
        if (!occupyHold && !nukePending && lastActivity + staleWindow < Game.time) {
            if (keepFormingTarget(key)) continue;
            log.a(`Canceling operation in ${roomLink(key)} — stale.`, 'HIGH COMMAND: ');
            stampOperationCooldown(key, target);
            delete Memory.targetRooms[key];
            continue;
        }

        if (owner === MY_USERNAME && !(target.manual && type === 'guard')) {
            log.a(`Canceling operation in ${roomLink(key)} — targeting our own room.`, 'HIGH COMMAND: ');
            if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
            continue;
        }

        if (owner && (FRIENDLIES.includes(owner) || checkForNap(owner)) && !(target.manual && type === 'guard')) {
            log.a(`Canceling operation in ${roomLink(key)} — allied/NAP room.`, 'HIGH COMMAND: ');
            if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
            continue;
        }

        if (!nukePending && !(target.dDay && target.dDay > Game.time) &&
            type !== 'scout' && type !== 'guard' && type !== 'roomDenial' && owner &&
            !keepOffensiveOp(owner, key, warTargetUsers)) {
            log.a(`Canceling operation in ${roomLink(key)} — ${owner} no longer a threat.`, 'HIGH COMMAND: ');
            if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
            continue;
        }

        if (!occupyHold && !nukePending && target.waves && target.waves >= (target.waveLimit || (type === 'roomDenial' ? 12 : 8))) {
            if (type === 'roomDenial') {
                const nuke = tryOffensiveNuke(key);
                if (nuke === true || nuke === 'pending') continue;
            }
            log.a(`Canceling operation in ${roomLink(key)} — max waves reached.`, 'HIGH COMMAND: ');
            if (type === 'roomDenial' || type === 'stronghold') {
                try {
                    require('playerIntel').noteStruggle(key, owner, 'w', target.routeLosses || target.waves || 0, Game.time, INTEL[key]);
                } catch (e) { /* intel optional */
                }
            }
            stampOperationCooldown(key, target);
            if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
            continue;
        }

        if (!occupyHold && !nukePending && target.friendlyDead && target.tick + CREEP_LIFE_TIME < Game.time) {
            const ratio = target.friendlyDead / (target.enemyDead || 100);
            if (ratio > 2 && target.friendlyDead > 5000) {
                // Hold only when a launcher can still reach this war target.
                if (type === 'roomDenial' && offensiveNukePossible(key)) continue;
                log.a(`Canceling operation in ${roomLink(key)} — unsustainable casualties (${ratio.toFixed(2)}).`, 'HIGH COMMAND: ');
                if (type === 'roomDenial' || type === 'stronghold') {
                    try {
                        require('playerIntel').noteStruggle(key, owner, 'c', target.routeLosses || target.waves || 0, Game.time, INTEL[key]);
                    } catch (e) { /* intel optional */
                    }
                }
                stampOperationCooldown(key, target);
                if (keepFormingTarget(key)) continue;
                delete Memory.targetRooms[key];
                continue;
            }
        }
    }
}

function trimOutsideSiegeRing(activeSiege, warTargetUsers) {
    const campaign = Memory._campaign;
    if (campaign && campaign.user) {
        for (const key in Memory.targetRooms) {
            const op = Memory.targetRooms[key];
            if (!op || op.manual || op.type !== 'roomDenial') continue;
            if (hasPendingNuke(op)) continue;
            if (isSectorCrushOp(op, key)) continue;
            const owner = INTEL[key] && intelOwner(INTEL[key]);
            // Threats and the defensive bubble stay, same as keepOffensiveOp.
            // Campaign membership is included in that check.
            if (keepOffensiveOp(owner, key, warTargetUsers)) continue;
            if (keepFormingTarget(key)) continue;
            log.a(`Canceling roomDenial in ${roomLink(key)} — not the campaign.`, 'HIGH COMMAND: ');
            stampOperationCooldown(key, op);
            delete Memory.targetRooms[key];
            activeSiege--;
        }
        return activeSiege;
    }
    if (!warTargetUsers || !warTargetUsers.size) return activeSiege;
    const dMin = minEmpireDist(warTargetUsers);
    if (!Number.isFinite(dMin)) return activeSiege;
    const cap = dMin + SIEGE_RING;
    const inRing = [];
    const outRing = [];
    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op || op.manual || op.type !== 'roomDenial') continue;
        if (hasPendingNuke(op)) continue;
        if (isSectorCrushOp(op, key)) continue;
        const dist = empireDistance(key);
        if (dist <= cap) inRing.push({key, op, dist});
        else outRing.push({key, op, dist});
    }
    outRing.sort((a, b) => a.dist - b.dist);
    const keepStretch = inRing.length ? 0 : 1;
    for (let i = keepStretch; i < outRing.length; i++) {
        const s = outRing[i];
        if (keepFormingTarget(s.key)) continue;
        log.a(`Canceling roomDenial in ${roomLink(s.key)} — outside siege ring.`, 'HIGH COMMAND: ');
        stampOperationCooldown(s.key, s.op);
        delete Memory.targetRooms[s.key];
        activeSiege--;
    }
    return activeSiege;
}

function trimExcessSieges(activeSiege) {
    if (activeSiege <= state.SIEGE_LIMIT) return activeSiege;
    const sieges = [];
    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op || op.manual || op.type !== 'roomDenial') continue;
        if (hasPendingNuke(op)) continue;
        if (isSectorCrushOp(op, key)) continue;
        sieges.push({key, op, dist: empireDistance(key)});
    }
    sieges.sort((a, b) => {
        const ownerA = INTEL[a.key] && intelOwner(INTEL[a.key]);
        const ownerB = INTEL[b.key] && intelOwner(INTEL[b.key]);
        const campA = isCampaignTarget(ownerA, a.key) ? 1 : 0;
        const campB = isCampaignTarget(ownerB, b.key) ? 1 : 0;
        if (campA !== campB) return campA - campB;
        return b.dist - a.dist;
    });
    for (let i = 0; i < sieges.length && activeSiege > state.SIEGE_LIMIT; i++) {
        const s = sieges[i];
        if (keepFormingTarget(s.key)) continue;
        log.a(`Canceling roomDenial in ${roomLink(s.key)} — over siege limit.`, 'HIGH COMMAND: ');
        stampOperationCooldown(s.key, s.op);
        delete Memory.targetRooms[s.key];
        activeSiege--;
    }
    return activeSiege;
}

module.exports = {
    manageMilitary,
};
