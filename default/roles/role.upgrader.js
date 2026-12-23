/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {planUpgraderNeed, funnelSpendHeld} = require('bodyEconomic');
const {liveControllerLink, roomExpectsUpgradePad} = require('bodyHelpers');
const {
    pickLinkUpgradeStand,
    pickContainerUpgradeStand,
    linkUpgradeStandPenalty,
} = require('planUtils');
const {clearTrailerTowState} = require('pathUtils');

const RETIRE_INTERVAL = 10;
const SURPLUS_GRACE = 50;
// Upgraders above this TTL are never recycled, suicided or culled. In
// particular, an immobile body cannot walk to a spawn and killing it only opens
// a quota gap. A fresh body is never surplus (isYoung).
const CULL_SAFE_TTL = 500;
const retireCache = {};
const retireBuiltAt = {};

/**
 * Rebuild funding floor. While a dynamic rebuild runs, storage at or below
 * this (or no storage at all) drops upgrade spend to the 1-WORK keeper.
 * Kept local to the role (no bodyEconomic export dependency); must match
 * rebuildStockStarved in bodyEconomic.js.
 */
function rebuildStockStarved(room) {
    if (!room || !room.memory || !room.memory.rebuild || !room.memory.rebuild.on) return false;
    const floor = 20000;
    const stock = (room.storage && room.storage.store && room.storage.store[RESOURCE_ENERGY]) || 0;
    return stock <= floor;
}

function creepTTL(creep) {
    const ttl = creep && creep.ticksToLive;
    return typeof ttl === 'number' && isFinite(ttl) ? ttl : 1500;
}

function isCullProtected(creep) {
    const ttl = creep && creep.ticksToLive;
    // Unknown TTL is never protected. Any creep above the threshold is protected,
    // mobile or not: a mobile body can still be stranded off-pad and must not be
    // recycled while its TTL is high.
    if (typeof ttl !== 'number' || !isFinite(ttl) || ttl <= CULL_SAFE_TTL) return false;
    return true;
}

function standRecheckDue(creep) {
    const n = creep.name;
    let h = 0;
    for (let i = 0; i < n.length; i++) h = (h + n.charCodeAt(i) * (i + 1)) | 0;
    return (Game.time + (h >>> 0)) % 100 === 0;
}


 // Ticks the pad may stay down before upgraders fall back to mobile upgrading.
 // Drone existence is not a coverage check: a live drone may be building or
 // travelling while the controller receives no upgrade energy.
const PAD_DOWN_FALLBACK_TICKS = 100;

/**
 * True when the pad has been down for PAD_DOWN_FALLBACK_TICKS. Tracks the
 * down-since tick in room memory. After the grace period, use the mobile
 * fallback even if a drone exists; otherwise a busy drone can keep every
 * replacement upgrader in the recycle path and stall the controller forever.
 */
function padDownFallback(room, expectsPad, canStation) {
    if (!room || !room.memory) return false;
    if (canStation || !expectsPad) {
        room.memory.upgraderPadDownSince = undefined;
        return false;
    }
    if (!room.memory.upgraderPadDownSince) room.memory.upgraderPadDownSince = Game.time;
    if (Game.time - room.memory.upgraderPadDownSince < PAD_DOWN_FALLBACK_TICKS) return false;
    return true;
}

function getUpgraderRetireState(room) {
    const prev = retireCache[room.name];
    const builtAt = retireBuiltAt[room.name] || 0;
    if (prev && (builtAt === Game.time || builtAt + RETIRE_INTERVAL > Game.time)) return prev;

    const energyInfo = room.energyInfo;
    const plan = planUpgraderNeed(room, {
        spareIncome: (energyInfo && energyInfo.spareIncome) || 0,
        trend: (energyInfo && energyInfo.trend) || 0,
    });
    const creeps = room.myCreeps || [];
    const pack = [];
    const ctrl = room.controller;
    const padLink = room._upgraderPadLink;
    const padContainer = room._upgraderPadContainer;
    // A creep is effective when it can actually reach the controller and work:
    // mobile bodies can walk, and 0-MOVE bodies must already be in range with
    // energy or adjacent to a pad they can withdraw from. A stranded protected
    // body must never be chosen as the rebuild keeper or counted as live work,
    // or the effective upgrader is retired and the controller stalls.
    const isEffective = (c) => {
        if (!c || !c.pos) return false;
        if (c.hasActiveBodyparts(MOVE)) return true;
        if (!ctrl) return false;
        if (c.pos.getRangeTo(ctrl) > 3) return false;
        if (c.store && c.store[RESOURCE_ENERGY] > 0) return true;
        if (padLink && c.pos.getRangeTo(padLink) <= 1) return true;
        if (padContainer && c.pos.getRangeTo(padContainer) <= 1) return true;
        return false;
    };
    let bestLiveWork = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
        if (c.spawning || (c.ticksToLive || 1500) < 200) continue;
        pack.push(c);
        if (!isEffective(c)) continue;
        const w = c.getActiveBodyparts(WORK);
        if (w > bestLiveWork) bestLiveWork = w;
    }
    const rebuildStarved = rebuildStockStarved(room);
    let rebuildKeep = null;
    if (rebuildStarved) {
        for (let i = 0; i < pack.length; i++) {
            const c = pack[i];
            if (!rebuildKeep) {
                rebuildKeep = c;
                continue;
            }
            const ce = isEffective(c);
            const ke = isEffective(rebuildKeep);
            if (ce !== ke) {
                if (ce) rebuildKeep = c;
                continue;
            }
            const w = c.getActiveBodyparts(WORK);
            const kw = rebuildKeep.getActiveBodyparts(WORK);
            if (w > kw || (w === kw && (c.ticksToLive || 0) > (rebuildKeep.ticksToLive || 0))) {
                rebuildKeep = c;
            }
        }
    }
    // Previous pass guarded shouldRetire() against TTL > 500 but left the
    // cull map built from the whole pack: a protected creep could be marked
    // cull (and saved only by shouldRetire), while the cullable excess creep
    // that should have been marked survived. It also counted stranded
    // protected creeps toward the quota. Only cullable creeps are ever
    // marked, and only as many as the total pack exceeds plan.count by
    // (plan.count already includes stranded protected creeps -- see
    // bodyEconomic planUpgraderNeed).
    const cullable = pack.filter(c => !isCullProtected(c));
    const over = pack.length > plan.count && cullable.length > 0;
    let hasLeftover = false;
    if (over) {
        for (let i = 0; i < cullable.length; i++) {
            const w = cullable[i].getActiveBodyparts(WORK);
            if (w <= 4 || (bestLiveWork >= 8 && w < bestLiveWork * 0.5)) {
                hasLeftover = true;
                break;
            }
        }
    }
    const surplusSince = over ? ((prev && prev.surplusSince) || Game.time) : 0;
    const cullNow = over && (hasLeftover || (surplusSince && Game.time - surplusSince >= SURPLUS_GRACE));
    const cull = {};
    if (cullNow) {
        const excess = pack.length - plan.count;
        // Cull ineffective, smallest, oldest bodies first. Previous pass
        // sorted largest-first, so surplus culling killed the only
        // effective upgrader and kept a small dud on the controller.
        const sorted = cullable.slice().sort((a, b) => {
            const ea = isEffective(a) ? 1 : 0;
            const eb = isEffective(b) ? 1 : 0;
            if (ea !== eb) return ea - eb;
            const dw = a.getActiveBodyparts(WORK) - b.getActiveBodyparts(WORK);
            if (dw) return dw;
            return (a.ticksToLive || 0) - (b.ticksToLive || 0);
        });
        for (let i = 0; i < Math.min(excess, sorted.length); i++) cull[sorted[i].id] = true;
    }
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const stored = (room.rawEnergy || 0) > 1000;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    const state = {
        rebuildStarved,
        rebuildKeep: rebuildKeep ? rebuildKeep.id : null,
        cull,
        bestLiveWork,
        surplusSince,
        cullReboot: rcl < 8 && plan.maxWork >= 8 && ((room.energyState || 0) >= 1 || stored)
            && cap && avail >= cap * 0.85,
    };
    retireCache[room.name] = state;
    retireBuiltAt[room.name] = Game.time;
    return state;
}

/**
 * Adjacent feed sources (link/container) that currently hold energy, best first.
 * A source that can fill the creep ranks above one that cannot; the link wins
 * a tie. Empty or non-adjacent sources are excluded.
 */
function feedSourcesHere(creep, link, container) {
    const free = (creep.store && creep.store.getFreeCapacity)
        ? (creep.store.getFreeCapacity(RESOURCE_ENERGY) || 0)
        : 0;
    const options = [];
    if (link && link.store && creep.pos.isNearTo(link) && (link.store[RESOURCE_ENERGY] || 0) > 0) {
        options.push({target: link, energy: link.store[RESOURCE_ENERGY], isLink: true});
    }
    if (container && container.store && creep.pos.isNearTo(container) && (container.store[RESOURCE_ENERGY] || 0) > 0) {
        options.push({target: container, energy: container.store[RESOURCE_ENERGY], isLink: false});
    }
    options.sort((a, b) => {
        const fillA = a.energy >= free ? 1 : 0;
        const fillB = b.energy >= free ? 1 : 0;
        if (fillA !== fillB) return fillB - fillA;
        if (a.isLink !== b.isLink) return a.isLink ? -1 : 1;
        return b.energy - a.energy;
    });
    return options;
}

function ensureUpgraderPadState(room) {
    if (!room) return null;
    if (room._upgraderPadStateTick !== Game.time) {
        room._upgraderPadStateTick = Game.time;
        room._upgraderPadLink = liveControllerLink(room);
        room._upgraderPadContainer = global.resolveControllerContainer(room);
        room._upgraderPadExpects = roomExpectsUpgradePad(room);
        room._upgraderStandPenaltyTick = Game.time;
        room._upgraderStandPenalty = Object.create(null);
    }
    return room;
}

function cachedLinkUpgradeStandPenalty(room, pos) {
    if (!room || !pos) return 0;
    ensureUpgraderPadState(room);
    if (room._upgraderStandPenaltyTick !== Game.time || !room._upgraderStandPenalty) {
        room._upgraderStandPenaltyTick = Game.time;
        room._upgraderStandPenalty = Object.create(null);
    }
    const key = pos.x + ',' + pos.y + ',' + (pos.roomName || room.name);
    if (!Object.prototype.hasOwnProperty.call(room._upgraderStandPenalty, key)) {
        room._upgraderStandPenalty[key] = linkUpgradeStandPenalty(room, pos);
    }
    return room._upgraderStandPenalty[key];
}

class RoleUpgrader {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        ensureUpgraderPadState(this.room);
        this.container = this.room._upgraderPadContainer;
        this.link = this.room._upgraderPadLink;
        this.performRoleActions();
    }

    performRoleActions() {
        // Armed for a few ticks after a spike/timeout only. Null (no getUsed) otherwise.
        const fs = typeof fineSampler === 'function' ? fineSampler(this.room.name) : null;
        if (this.housekeeping()) {
            if (fs) fs.mark('up.hk');
            return;
        }
        if (fs) fs.mark('up.hk');
        if (!this.creep.memory.other) this.creep.memory.other = {};
        const canStation = !!(this.link || this.container);
        const expectsPad = this.room._upgraderPadExpects;
        const noMove = this.creep.memory.other.noMove || !this.creep.hasActiveBodyparts(MOVE);
        // Pad rooms park on a stand even with 1 MOVE (walk-in extras).
        const padDown = padDownFallback(this.room, expectsPad, canStation);
        let step;
        if (canStation) {
            this.stationaryUpgrading();
            step = 'up.stat';
        } else if (!canStation && expectsPad && !this.isYoung() && !padDown
            && !isCullProtected(this.creep)) {
            // Pad is down. Do not haul as a moving upgrader — drones rebuild
            // the container/link and cover downgrade. Recycle this slot.
            this.retireForPadRebuild();
            step = 'up.ret';
        } else if (!canStation && noMove && !this.isYoung() && !padDown
            && !isCullProtected(this.creep)) {
            this.creep.recycleCreep();
            step = 'up.rec';
        } else if (!canStation && noMove) {
            // Protected (>500 TTL) immobile creep with the pad down: never
            // recycle it (zero deaths above 500), but do not send it
            // mobile-upgrading either -- a 0-MOVE creep cannot withdraw or
            // walk, so that loop stalls the controller while it occupies
            // the quota. Park/tow it in controller range to praise, and let
            // planUpgraderNeed spawn a walking replacement alongside it.
            this.retireForPadRebuild();
            step = 'up.ret';
        } else {
            this.mobileUpgrading();
            step = 'up.mob';
        }
        if (fs) fs.mark(step);
    }

    /** Born within the last 50 ticks. Recycling a fresh body wastes its spawn energy. */
    isYoung() {
        if (this.creep.spawning) return true;
        return (this.creep.ticksToLive || 0) > 1450;
    }

    housekeeping() {
        // Retire before boost so a surplus body does not eat minerals and then suicide.
        // Explicit TTL guard as defense in depth: shouldRetire() already
        // returns false above CULL_SAFE_TTL, but no path here may ever
        // recycle/suicide a creep with ticksToLive above 500.
        if (this.shouldRetire() && !isCullProtected(this.creep)) {
            if (!this.creep.hasActiveBodyparts(MOVE)) this.creep.suicide();
            else this.creep.recycleCreep();
            return true;
        }
        if (this.creep.tryToBoost()) return true;
        return false;
    }

    shouldRetire() {
        if (this.creep.spawning) return false;
        if (creepTTL(this.creep) < 200) return false;
        if (isCullProtected(this.creep)) return false;
        // A fresh body is never surplus-culled; the spawn energy is already spent.
        if (this.isYoung()) return false;
        const state = getUpgraderRetireState(this.room);
        if (state.cull[this.creep.id]) return true;
        // Rebuild is short on funding: only the keeper stays on the controller.
        if (state.rebuildStarved && this.creep.id !== state.rebuildKeep) return true;
        // Reboot leftovers (2–3W) only, and only once a full body is live.
        // Suiciding the only parked upgrader the tick spawn fill hits 85%
        // is the RCL7 "upgrade a few ticks then die" loop.
        const work = this.creep.getActiveBodyparts(WORK);
        return !!(state.cullReboot && work <= 4 && state.bestLiveWork > work);
    }

    /** Keeper under a short rebuild duty-cycles so average spend is near 1 e/t. */
    rebuildSpendHeld() {
        const state = getUpgraderRetireState(this.room);
        if (!(state.rebuildStarved && state.rebuildKeep === this.creep.id)) return false;
        const work = this.creep.getActiveBodyparts(WORK);
        if (work <= 1) return false;
        return Game.time % work !== 0; // spend on 1 tick in `work`
    }

    /**
     * Funnel-held bodies duty-cycle to ~1 e/t instead of idling forever.
     * Previous pass sized the funnel keeper to 1 WORK in bodyEconomic but
     * left this role idling on funnelSpendHeld() unconditionally, so the
     * 1W keeper never upgraded and the controller stalled (E43S9). A 1-WORK
     * body spends at most 1/tick and must be allowed to hold the controller;
     * larger bodies spend 1 tick in `work`, mirroring rebuildSpendHeld.
     */
    funnelSpendAllowed() {
        const work = this.creep.getActiveBodyparts(WORK);
        if (work <= 1) return true;
        return Game.time % work === 0;
    }

    spendHeld() {
        if (this.rebuildSpendHeld()) return true;
        if (funnelSpendHeld(this.room) && !this.funnelSpendAllowed()) return true;
        return false;
    }

    retireForPadRebuild() {
        const controller = this.room.controller;
        const inRange = controller && this.creep.pos.getRangeTo(controller) <= 3;
        if (this.creep.store[RESOURCE_ENERGY] > 0 && inRange && !this.spendHeld()) {
            this.creep.upgradeController(controller);
            return;
        }
        // Spawn already dropped the slot while the pad is down. Killing a
        // 0-MOVE that can still praise (or be towed to range) just opens a gap.
        // Protected (TTL above CULL_SAFE_TTL) creeps are never recycled, even
        // when mobile. Park them in range instead.
        if (!this.creep.hasActiveBodyparts(MOVE) || isCullProtected(this.creep)) {
            // Do not leave a stale inPosition flag behind: it made the spawn
            // planner treat an off-pad zombie as an effective upgrader.
            this.creep.memory.inPosition = undefined;
            if (this.creep.memory.other) this.creep.memory.other.stationary = undefined;
            if (!inRange && controller) this.creep.shibMove(controller, {range: 3});
            return;
        }
        // Only unprotected mobile bodies reach here, so recycling is safe: the
        // creep can walk to a spawn. Re-check explicitly: no path in this
        // role may recycle/suicide a creep above CULL_SAFE_TTL, even if the
        // MOVE check above is bypassed by a future edit or a mock body.
        if (isCullProtected(this.creep)) {
            if (!inRange && controller) this.creep.shibMove(controller, {range: 3});
            return;
        }
        this.creep.recycleCreep();
    }

    stationaryUpgrading() {
        if (this.spendHeld()) {
            // Re-check next tick. The previous pass's idleFor(5) could skip the
            // only tick where Game.time % work === 0 and repeatedly wake on a
            // held tick, leaving the controller stalled indefinitely.
            return;
        }
        if (!this.container && !this.link) {
            const expectsPad = this.room._upgraderPadExpects;
            if (!padDownFallback(this.room, expectsPad, false)) {
                return this.retireForPadRebuild();
            }
            return this.mobileUpgrading();
        }
        if (!this.creep.hasActiveBodyparts(MOVE)) this.creep.memory.other.noMove = true;
        const canFeed = this.canWithdrawHere();
        const inUpgradeRange = this.creep.pos.getRangeTo(this.room.controller) <= 3;
        const hasEnergy = (this.creep.store[RESOURCE_ENERGY] || 0) > 0;
        // Only the link-adjacent tiles can withdraw. A funnel pack of 20 still
        // upgrades from the other range-3 tiles. Clearing inPosition on !canFeed
        // made those bodies shibMove every tick (up@room:62).
        // A 0-MOVE creep cannot walk off a blocking stand, so it must upgrade
        // from where it is rather than idling the controller.
        const blockingStand = this.creep.hasActiveBodyparts(MOVE)
            && this.link && cachedLinkUpgradeStandPenalty(this.room, this.creep.pos) <= -40;
        if (this.creep.memory.inPosition && (!inUpgradeRange || (!hasEnergy && !canFeed) || blockingStand)) {
            this.creep.memory.inPosition = undefined;
        }
        const standOk = this.creep.memory.inPosition && inUpgradeRange && !blockingStand
            && (hasEnergy || canFeed);
        if (standOk) {
            this.creep.memory.other.stationary = true;
        } else {
            this.creep.memory.other.stationary = undefined;
            // Already able to work: lock this tile so leftover dest cannot
            // keep a truck. Spawn waiters are out of range and still path.
            if (inUpgradeRange && (hasEnergy || canFeed) && !blockingStand) {
                this.parkAtStand(this.creep.pos);
            } else if (!this.creep.memory.inPosition || standRecheckDue(this.creep) || blockingStand) {
                const targetPos = this.findUpgradePosition();
                if (targetPos) {
                    if (!this.tryOccupyStand(targetPos)) return;
                } else {
                    const fallback = this.link || this.container;
                    return this.creep.shibMove(fallback, {range: 1});
                }
            }
        }

        const result = this.creep.upgradeController(this.room.controller);
        if (result === OK) {
            this.withdraw();
        } else if (result === ERR_NOT_IN_RANGE) {
            const stand = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
            if (stand) {
                return this.creep.shibMove(new RoomPosition(stand.x, stand.y, stand.roomName || this.room.name), {range: 0});
            }
            this.creep.shibMove(this.room.controller, {range: 3});
        } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
            this.withdraw();
        }
    }

    mobileUpgrading() {
        if (this.spendHeld()) {
            // Do not idle across the next modular spend tick; see
            // stationaryUpgrading. Held creeps must re-evaluate every tick.
            return;
        }
        // The mobile fallback is not viable for a 0-MOVE body, including when
        // padDown is true. Park/tow it instead of idling while it blocks quota.
        if (!this.creep.hasActiveBodyparts(MOVE)) {
            return this.retireForPadRebuild();
        }
        if (this.creep.store[RESOURCE_ENERGY] > 0) {
            const result = this.creep.upgradeController(this.room.controller);
            if (result === OK) {
                this.creep.memory.other.stationary = true;
            } else if (result === ERR_NOT_IN_RANGE) {
                this.creep.shibMove(this.room.controller, {range: 3});
            } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
                this.creep.memory.other.stationary = undefined;
                this.withdraw();
            }
        } else if (this.creep.memory.energyDestination || this.creep.locateEnergy()) {
            this.creep.memory.other.stationary = undefined;
            this.creep.withdrawResource();
        } else if (this.container && this.container.store && this.container.store[RESOURCE_ENERGY] > 0) {
            this.creep.memory.other.stationary = undefined;
            this.creep.withdrawResource(this.container);
        } else {
            this.creep.memory.other.stationary = undefined;
            this.creep.idleFor(5);
        }
    }

    collectTakenStands() {
        const room = this.room;
        if (room._upgraderTakenTick !== Game.time || !room._upgraderTaken) {
            const taken = {};
            const creeps = room.myCreeps || [];
            const ctrl = room.controller;
            for (let i = 0; i < creeps.length; i++) {
                const c = creeps[i];
                if (!c || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
                const p = c.memory.upgradeStandPos || c.memory.linkUpgradePos;
                if (p) taken[`${p.x}_${p.y}`] = true;
                if (c.memory.inPosition) taken[`${c.pos.x}_${c.pos.y}`] = true;
                else if (!c.hasActiveBodyparts(MOVE) && ctrl && c.pos.getRangeTo(ctrl) <= 3) {
                    taken[`${c.pos.x}_${c.pos.y}`] = true;
                }
            }
            room._upgraderTaken = taken;
            room._upgraderTakenTick = Game.time;
        }
        const copy = Object.assign({}, room._upgraderTaken);
        const mine = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (mine) delete copy[`${mine.x}_${mine.y}`];
        delete copy[`${this.creep.pos.x}_${this.creep.pos.y}`];
        return copy;
    }

    rememberStand(pos) {
        const room = this.room;
        const prev = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (room._upgraderTaken && room._upgraderTakenTick === Game.time && prev) {
            delete room._upgraderTaken[`${prev.x}_${prev.y}`];
        }
        if (!pos) {
            this.creep.memory.upgradeStandPos = undefined;
            this.creep.memory.linkUpgradePos = undefined;
            return;
        }
        const rec = {x: pos.x, y: pos.y, roomName: pos.roomName};
        this.creep.memory.upgradeStandPos = rec;
        this.creep.memory.linkUpgradePos = rec;
        if (room._upgraderTakenTick === Game.time) {
            if (!room._upgraderTaken) room._upgraderTaken = {};
            room._upgraderTaken[`${pos.x}_${pos.y}`] = true;
        }
    }

    parkAtStand(pos) {
        if (pos) this.rememberStand(pos);
        this.creep.memory.inPosition = true;
        this.creep.memory.other.stationary = true;
        if (this.creep.memory.towDestination || this.creep.memory.towCreep) {
            clearTrailerTowState(this.creep);
        }
    }

    canWithdrawHere() {
        return feedSourcesHere(this.creep, this.link, this.container).length > 0;
    }

    tryOccupyStand(targetPos) {
        if (!targetPos) return false;
        if (this.creep.pos.isEqualTo(targetPos)) {
            this.parkAtStand(targetPos);
            return true;
        }
        const occ = targetPos.checkForCreep && targetPos.checkForCreep();
        const handoff = occ && (occ.id === this.creep.memory.towCreep
            || (occ.memory && occ.memory.trailer === this.creep.id));
        if (occ && !handoff && occ.id !== this.creep.id
            && this.creep.pos.getRangeTo(this.room.controller) <= 3
            && this.canWithdrawHere()) {
            this.parkAtStand(this.creep.pos);
            return true;
        }
        this.creep.shibMove(targetPos, {range: 0});
        return false;
    }

    containerStandValid(pos) {
        if (!pos || !this.container || !this.room.controller) return false;
        if (pos.roomName && pos.roomName !== this.room.name) return false;
        if (pos.getRangeTo(this.room.controller) > 3) return false;
        const onPad = pos.isEqualTo(this.container.pos);
        if (!onPad && !pos.isNearTo(this.container)) return false;
        if (pos.checkForWall()) return false;
        if (!onPad && pos.checkForObstacleStructure()) return false;
        return true;
    }

    linkStandValid(pos) {
        if (!pos || !this.link || !this.room.controller) return false;
        if (pos.roomName && pos.roomName !== this.room.name) return false;
        if (!pos.isNearTo(this.link)) return false;
        if (pos.getRangeTo(this.room.controller) > 3) return false;
        if (pos.checkForWall() || pos.checkForObstacleStructure()) return false;
        return true;
    }

    findUpgradePosition() {
        const taken = this.collectTakenStands();
        const existing = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (existing && !taken[`${existing.x}_${existing.y}`]) {
            const pos = new RoomPosition(existing.x, existing.y, existing.roomName || this.room.name);
            if (this.linkStandValid(pos) || this.containerStandValid(pos)) {
                this.rememberStand(pos);
                return pos;
            }
        }
        if (this.link) {
            const picked = pickLinkUpgradeStand(this.room, this.link, taken);
            if (picked) {
                this.rememberStand(picked);
                return picked;
            }
        }
        if (this.container) {
            const picked = pickContainerUpgradeStand(this.room, this.container, taken);
            if (picked) {
                this.rememberStand(picked);
                return picked;
            }
        }
        this.rememberStand(undefined);
        return undefined;
    }

    withdraw() {
        // Every adjacent link/container holding energy, best first. If the top
        // pick refuses (e.g. it emptied this tick), fall through to the next.
        const sources = feedSourcesHere(this.creep, this.link, this.container);
        for (let i = 0; i < sources.length; i++) {
            const result = this.creep.withdraw(sources[i].target, RESOURCE_ENERGY);
            if (result === OK) return result;
        }
        if (sources.length) {
            return ERR_NOT_ENOUGH_RESOURCES;
        } else if (this.room.level < 4 && Game.time % 10 === 0) {
            const nearbyUpgrader = this.creep.pos.findInRange(this.room.myCreeps, 1, {filter: c => c.id !== this.creep.id && c.memory.role === 'upgrader' && c.store[RESOURCE_ENERGY] > 0})[0];
            if (nearbyUpgrader) {
                return nearbyUpgrader.transfer(this.creep, RESOURCE_ENERGY);
            }
        }
    }
}

profiler.registerClass(RoleUpgrader, 'Upgrader');
module.exports = RoleUpgrader;
