/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {planUpgraderNeed, funnelSpendHeld, bootstrapEconomy, bootstrapExtensionSitesQueued} = require('bodyEconomic');
const {liveControllerLink, roomExpectsUpgradePad} = require('bodyHelpers');
const {
    pickLinkUpgradeStand,
    pickContainerUpgradeStand,
    linkUpgradeStandPenalty,
} = require('planUtils');
const {clearTrailerTowState} = require('pathUtils');
const templePolicy = require('temple');

/**
 * Nearest queued RCL2 extension site under bootstrap, or null. Build-first
 * bootstrap: extensions raise capacity 300->550 and unlock a 5-WORK
 * upgrader, so they outrank upgrading at the 300-capacity ceiling.
 */
function nearestExtensionSite(room, pos) {
    if (!room || !pos || !bootstrapExtensionSitesQueued(room)) return null;
    const sites = room.constructionSites || [];
    let best = null;
    let bestRange = Infinity;
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || s.structureType !== STRUCTURE_EXTENSION) continue;
        const r = pos.getRangeTo(s);
        if (r < bestRange) {
            best = s;
            bestRange = r;
        }
    }
    return best;
}

/**
 * Spend carried energy on the nearest queued extension site. Returns true
 * when a build/move intent was issued. A parked 0-MOVE body that cannot
 * reach a site returns false so the caller falls back to upgrading.
 */
function tryBuildExtensionSite(creep, room) {
    if ((creep.store[RESOURCE_ENERGY] || 0) <= 0) return false;
    const site = nearestExtensionSite(room, creep.pos);
    if (!site) return false;
    if (creep.pos.getRangeTo(site) <= 3) {
        return creep.build(site) === OK;
    }
    if (!creep.hasActiveBodyparts(MOVE)) return false;
    creep.shibMove(site, {range: 3});
    return true;
}

const RETIRE_INTERVAL = 10;
const SURPLUS_GRACE = 50;
const retireCache = {};
const retireBuiltAt = {};

// Name hashes never change, so parked upgraders do not re-hash every tick.
const NAME_HASH = Object.create(null);
let nameHashCount = 0;
const NAME_HASH_MAX = 2000;

function nameHash(n) {
    const known = NAME_HASH[n];
    if (known !== undefined) return known;
    let h = 0;
    for (let i = 0; i < n.length; i++) h = (h + n.charCodeAt(i) * (i + 1)) | 0;
    h = h >>> 0;
    if (nameHashCount >= NAME_HASH_MAX) {
        for (const key in NAME_HASH) delete NAME_HASH[key];
        nameHashCount = 0;
    }
    NAME_HASH[n] = h;
    nameHashCount++;
    return h;
}

function standRecheckDue(creep) {
    return (Game.time + nameHash(creep.name)) % 100 === 0;
}

/**
 * Rebuild funding floor. While a dynamic rebuild runs, storage at or below
 * this (or no storage at all) drops upgrade spend to the 1-WORK keeper.
 */
function rebuildStockStarved(room) {
    if (!room || !room.memory || !room.memory.rebuild || !room.memory.rebuild.on) return false;
    const floor = 20000;
    const stock = (room.storage && room.storage.store && room.storage.store[RESOURCE_ENERGY]) || 0;
    return stock <= floor;
}

// Ticks the pad may stay down before upgraders fall back to mobile upgrading
// instead of recycling, when no drone is alive to rebuild it.
const PAD_DOWN_FALLBACK_TICKS = 100;
// Consecutive ticks a parked upgrader may sit on a dry stand before it sources
// energy itself. Stops a stalled feed from starving the controller.
const PAD_DRY_FALLBACK_TICKS = 3;
// Max ticks a dry-pad fallback stays in mobile sourcing mode so the creep can
// finish walking to storage/containers and return with energy instead of
// bouncing back onto the dry pad after a single tick.
const PAD_DRY_MOBILE_TICKS = 40;
// Consecutive failed controller actions (not dry, not OK) on a stand before the
// stand is treated as stale and dropped for a fresh pick.
const PAD_STALL_TICKS = 5;
// Ticks a stalled upgrader works mobile before it is allowed to re-pick a stand.
const PAD_STALL_FALLBACK_TICKS = 20;
// Consecutive ticks a spend hold may idle a creep that already carries energy.
// After this, the hold releases so the controller keeps progressing.
const SPEND_HOLD_MAX_TICKS = 10;
// Normal-sized upgraders with more ticks to live than this are never
// surplus-culled: the spawn energy is already spent, and killing one just
// forces a replacement. Tiny leftover bodies are still culled.
const CULL_TTL_PROTECT = 500;
// Bodies at or below this WORK count are tiny leftovers (reboot eggs) and
// stay cullable even above CULL_TTL_PROTECT.
const CULL_TINY_WORK = 4;

/**
 * True when a normal-sized upgrader (more than CULL_TINY_WORK WORK parts) has
 * more than CULL_TTL_PROTECT ticks to live. Such a body is never surplus-culled:
 * the spawn energy is already spent and killing it just forces a replacement.
 * Tiny leftover bodies stay cullable, and a missing ticksToLive (spawning,
 * mock) is never protected.
 */
function upgraderProtectedFromCull(creep) {
    if (!creep) return false;
    const ttl = creep.ticksToLive;
    if (typeof ttl !== 'number' || ttl <= CULL_TTL_PROTECT) return false;
    if (typeof creep.getActiveBodyparts !== 'function') {
        // Mock without body-part counts: fall back to the old immobile check.
        return !creep.hasActiveBodyparts(MOVE);
    }
    const work = creep.getActiveBodyparts(WORK) || 0;
    return work > CULL_TINY_WORK;
}

function roomHasDrone(room) {
    if (room._hasDroneTick === Game.time) return room._hasDrone;
    const creeps = room.myCreeps || [];
    let found = false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'drone' && !c.spawning) {
            found = true;
            break;
        }
    }
    room._hasDroneTick = Game.time;
    room._hasDrone = found;
    return found;
}

/**
 * True when the pad has been down for PAD_DOWN_FALLBACK_TICKS and no drone
 * exists to rebuild it. Tracks the down-since tick in room memory.
 */
function padDownFallback(room, expectsPad, canStation) {
    if (!room || !room.memory) return false;
    if (canStation || !expectsPad) {
        room.memory.upgraderPadDownSince = undefined;
        return false;
    }
    if (!room.memory.upgraderPadDownSince) room.memory.upgraderPadDownSince = Game.time;
    if (Game.time - room.memory.upgraderPadDownSince < PAD_DOWN_FALLBACK_TICKS) return false;
    return !roomHasDrone(room);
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
    let bestLiveWork = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
        if (c.spawning || (c.ticksToLive || 1500) < 200) continue;
        pack.push(c);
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
            const w = c.getActiveBodyparts(WORK);
            const kw = rebuildKeep.getActiveBodyparts(WORK);
            if (w < kw || (w === kw && (c.ticksToLive || 0) > (rebuildKeep.ticksToLive || 0))) {
                rebuildKeep = c;
            }
        }
    }
    const over = pack.length > plan.count;
    let hasLeftover = false;
    if (over) {
        for (let i = 0; i < pack.length; i++) {
            const w = pack[i].getActiveBodyparts(WORK);
            if (w <= CULL_TINY_WORK || (bestLiveWork >= 8 && w < bestLiveWork * 0.5)) {
                hasLeftover = true;
                break;
            }
        }
    }
    const surplusSince = over ? ((prev && prev.surplusSince) || Game.time) : 0;
    const cullNow = over && (hasLeftover || (surplusSince && Game.time - surplusSince >= SURPLUS_GRACE));
    const cull = {};
    if (cullNow) {
        pack.sort((a, b) => {
            const dw = b.getActiveBodyparts(WORK) - a.getActiveBodyparts(WORK);
            if (dw) return dw;
            return (b.ticksToLive || 0) - (a.ticksToLive || 0);
        });
        for (let i = plan.count; i < pack.length; i++) {
            const c = pack[i];
            // Surplus culls ignore the no-MOVE TTL protection, so an over-plan
            // parked body is freed. Pad-rebuild and no-MOVE recycle still protect.
            cull[c.id] = true;
        }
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
    if (creep._feedSrcTick === Game.time && creep._feedSrc) return creep._feedSrc;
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
    creep._feedSrcTick = Game.time;
    creep._feedSrc = options;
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
        if (this.tryParkedUpgrade()) {
            if (fs) fs.mark('up.park');
            return;
        }
        const canStation = !!(this.link || this.container);
        // Early room (owned, no storage yet): a missing structure must never
        // retire or recycle an upgrader. It upgrades as a mobile creep instead
        // of looping spawn -> recycle while no pad is ever built.
        const bootstrap = bootstrapEconomy(this.room);
        const early = !!(this.room.controller && !this.room.storage) || bootstrap;
        const expectsPad = !!this.room._upgraderPadExpects && !early;
        const noMove = !!this.creep.memory.other.noMove || !this.creep.hasActiveBodyparts(MOVE);
        const padDown = padDownFallback(this.room, expectsPad, canStation);
        let step;
        if (this.bootSitesQueued()) {
            // RCL2 bootstrap, extensions pending: mobile self-fetch and
            // build extensions first (see mobileUpgrading). Never park on
            // the pad here: draining the pad feed into the controller at
            // the 300-capacity ceiling leaves extensions unbuilt forever.
            this.mobileUpgrading();
            step = 'up.boot';
        } else if (bootstrap && !this.canWithdrawHere()) {
            // RCL1-2 bootstrap: no usable feed yet. Never park on an empty pad
            // or wait for a rebuild — upgrade from whatever energy is reachable.
            this.mobileUpgrading();
            step = 'up.boot';
        } else if (canStation) {
            this.stationaryUpgrading();
            step = 'up.stat';
        } else if (expectsPad && !this.isYoung() && !padDown) {
            // Storage room with the pad down: drones rebuild the container/link
            // and cover downgrade, so this slot is recycled.
            this.retireForPadRebuild();
            step = 'up.ret';
        } else if (!early && noMove && !this.isYoung() && !this.protectedFromCull() && !padDown
            && !templePolicy.isTempleRoom(this.room)) {
            this.creep.recycleCreep();
            step = 'up.rec';
        } else {
            this.mobileUpgrading();
            step = 'up.mob';
        }
        if (fs) fs.mark(step);
    }

    /**
     * Fast path for an upgrader already parked on its stand. Stand, stall, dry
     * and tow state was settled when inPosition was set, so it is not
     * re-derived here. Returns false to fall through to the full path whenever
     * a stand, stall, tow or bootstrap state may have changed.
     */
    tryParkedUpgrade() {
        const creep = this.creep;
        const other = creep.memory.other;
        if (!creep.memory.inPosition) return false;
        if (other.stallUntil || other.dryFallbackUntil) return false;
        if (creep.memory.towDestination || creep.memory.towCreep) return false;
        const ctrl = this.room.controller;
        if (!ctrl || creep.pos.getRangeTo(ctrl) > 3) return false;
        const hasEnergy = (creep.store[RESOURCE_ENERGY] || 0) > 0;
        const canFeed = this.canWithdrawHere();
        const hasMove = creep.hasActiveBodyparts(MOVE);
        if (!canFeed && !hasEnergy) {
            // A 0-MOVE upgrader parked at its work stand cannot walk to fetch
            // energy. Keep it parked and stationary instead of dropping
            // inPosition into dry-fallback / stand-reselect churn.
            if (!hasMove && this.atWorkStand()) {
                other.stationary = true;
                other.noMove = true;
                other.dryTicks = 0;
                if (this.room.memory) this.room.memory.upgraderPadDownSince = undefined;
                return true;
            }
            return false;
        }
        if (this.bootSitesQueued()) return false;
        if (standRecheckDue(creep)) return false;

        other.stationary = true;
        other.dryTicks = 0;
        if (!hasMove) other.noMove = true;
        if (this.room.memory) this.room.memory.upgraderPadDownSince = undefined;

        if (hasEnergy && this.spendHeldNow()) return true;

        const result = creep.upgradeController(ctrl);
        if (result === OK) {
            other.stallTicks = 0;
            if (canFeed) this.withdraw();
        } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
            if (canFeed) this.withdraw();
        } else if (this.noteStandStall()) {
            this.mobileUpgrading();
        }
        return true;
    }

    /** Stuck (0-MOVE/crawler) body above CULL_TTL_PROTECT ticks left is never recycled or culled. */
    protectedFromCull() {
        return upgraderProtectedFromCull(this.creep);
    }

    /** Born within the last 50 ticks. Recycling a fresh body wastes its spawn energy. */
    isYoung() {
        if (this.creep.spawning) return true;
        return (this.creep.ticksToLive || 0) > 1450;
    }

    /** Cached per tick: queued bootstrap extension sites in this room. */
    bootSitesQueued() {
        if (this._bootSitesTick === Game.time) return this._bootSites;
        this._bootSitesTick = Game.time;
        this._bootSites = bootstrapExtensionSitesQueued(this.room);
        return this._bootSites;
    }

    housekeeping() {
        // Retire before boost so a surplus body does not eat minerals and then suicide.
        if (this.shouldRetire()) {
            if (!this.creep.hasActiveBodyparts(MOVE)) this.creep.suicide();
            else this.creep.recycleCreep();
            return true;
        }
        if (this.creep.tryToBoost()) return true;
        return false;
    }

    shouldRetire() {
        if (this.creep.spawning) return false;
        // Temple bodies are the room's purpose: no surplus, rebuild or reboot culling.
        // This runs before the TTL and young-body checks, so a temple is never culled.
        if (templePolicy.isTempleRoom(this.room)) return false;
        if ((this.creep.ticksToLive || 1500) < 200) return false;
        // A fresh body is never surplus-culled; the spawn energy is already spent.
        if (this.isYoung()) return false;
        // Surplus and rebuild-starved culls ignore the no-MOVE TTL protection (see
        // getUpgraderRetireState): this path intentionally does not check
        // protectedFromCull(), so a surplus 0-MOVE body is freed after
        // SURPLUS_GRACE instead of accumulating. Pad-rebuild and the
        // no-MOVE recycle in performRoleActions still protect, where
        // recycling would just churn a replacement.
        // Bootstrap: no retire or cull while the feed and extensions are still coming up.
        if (bootstrapEconomy(this.room)) return false;
        const state = getUpgraderRetireState(this.room);
        if (state.cull[this.creep.id]) return true;
        // Rebuild is short on funding: only the keeper stays on the controller.
        if (state.rebuildStarved && this.creep.id !== state.rebuildKeep) return true;
        // Reboot leftovers (<= CULL_TINY_WORK WORK) only, and only once a full
        // body is live. Suiciding the only parked upgrader the tick spawn fill
        // hits 85% is the RCL7 "upgrade a few ticks then die" loop.
        const work = this.creep.getActiveBodyparts(WORK);
        return !!(state.cullReboot && work <= CULL_TINY_WORK && state.bestLiveWork > work);
    }

    /**
     * Bounded spend hold. Holds upgrade spend only for SPEND_HOLD_MAX_TICKS
     * real ticks while the creep carries energy; then the hold releases once
     * so the controller advances. Tracked by Game.time so idling cannot
     * multiply the hold window, and applied only at spend time so a 0-energy
     * creep still reaches the controller and picks up energy first.
     */
    spendHeldNow() {
        if (!this.creep.memory.other) this.creep.memory.other = {};
        const other = this.creep.memory.other;
        // Temple: the level/progress cap is absolute. The bounded hold window
        // below never releases it, or the controller would cross the very
        // boundary it is holding at.
        if (templePolicy.isTempleRoom(this.room)) {
            const carried = this.creep.store[RESOURCE_ENERGY] || 0;
            const heldAtCap = templePolicy.templeHoldsUpgrade(this.room,
                this.creep.getActiveBodyparts(WORK), carried, this.creep.id);
            if (heldAtCap) this.shedForDowngradeRefresh(carried);
            return heldAtCap;
        }
        const held = !!funnelSpendHeld(this.room) || this.rebuildSpendHeld();
        if (!held) {
            other.holdTicks = 0;
            other.holdSince = undefined;
            return false;
        }
        const energy = this.creep.store[RESOURCE_ENERGY] || 0;
        if (other.holdSince == null) other.holdSince = Game.time;
        if (energy > 0 && (Game.time - other.holdSince >= SPEND_HOLD_MAX_TICKS
            || (other.holdTicks || 0) >= SPEND_HOLD_MAX_TICKS)) {
            other.holdTicks = 0;
            other.holdSince = undefined;
            return false;
        }
        other.holdTicks = (other.holdTicks || 0) + 1;
        return true;
    }

    /**
     * Temple at its level cap with the downgrade timer low: the upgrade stays
     * held while the load would cross the boundary. Return the surplus to the
     * adjacent pad so the next spend is below the headroom and refreshes the
     * timer without leveling the controller.
     */
    shedForDowngradeRefresh(carried) {
        const shed = templePolicy.templeRefreshShed(this.room, carried, this.creep.id);
        if (!(shed > 0)) return;
        const pads = [this.container, this.link];
        for (let i = 0; i < pads.length; i++) {
            const pad = pads[i];
            if (!pad || !pad.store || !this.creep.pos.isNearTo(pad)) continue;
            const free = pad.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
            if (free <= 0) continue;
            this.creep.transfer(pad, RESOURCE_ENERGY, Math.min(shed, free));
            return;
        }
    }

    /** Keeper under a short rebuild duty-cycles so average spend is near 1 e/t. */
    rebuildSpendHeld() {
        const state = getUpgraderRetireState(this.room);
        if (!(state.rebuildStarved && state.rebuildKeep === this.creep.id)) return false;
        const work = this.creep.getActiveBodyparts(WORK);
        if (work <= 1) return false;
        return Game.time % work !== 0; // spend on 1 tick in `work`
    }

    retireForPadRebuild() {
        // Bootstrap: never recycle/wait for a pad that does not exist yet.
        if (bootstrapEconomy(this.room)) {
            this.mobileUpgrading();
            return;
        }
        // Temple bodies are never recycled for a pad rebuild; keep upgrading
        // (or request a tow) until the pad is back.
        if (templePolicy.isTempleRoom(this.room)) {
            this.mobileUpgrading();
            return;
        }
        // Normal-sized TTL > 500: never recycle. The mobile path publishes a
        // tow for a 0-MOVE body and keeps a crawler moving toward the controller.
        if (this.protectedFromCull()) {
            this.mobileUpgrading();
            return;
        }
        const controller = this.room.controller;
        const inRange = controller && this.creep.pos.getRangeTo(controller) <= 3;
        if (this.creep.store[RESOURCE_ENERGY] > 0 && inRange && !funnelSpendHeld(this.room)) {
            this.creep.upgradeController(controller);
            return;
        }
        // Spawn already dropped the slot while the pad is down. Killing a
        // 0-MOVE that can still praise (or be towed to range) just opens a gap.
        // Never call shibMove on a 0-MOVE body — it cannot walk and only burns pathfinder CPU.
        if (!this.creep.hasActiveBodyparts(MOVE)) {
            if (!inRange && controller) this.requestTowIfImmobile();
            return;
        }
        this.creep.recycleCreep();
    }

    stationaryUpgrading() {
        // 0-MOVE bodies parked at spawn never reach a stand on their own:
        // publish a tow destination here too (mobileUpgrading already does).
        // Crawlers publish a tow request but keep crawling (returns false).
        if (this.requestTowIfImmobile()) {
            this.creep.memory.other.stationary = undefined;
            this.creep.idleFor(5);
            return;
        }
        // Stall window after a stand was dropped: work mobile until it expires.
        const stallOther = this.creep.memory.other;
        if (stallOther.stallUntil) {
            if (Game.time < stallOther.stallUntil) return this.mobileUpgrading();
            stallOther.stallUntil = undefined;
        }
        // Bootstrap extension queue: a parked body that can reach a site
        // builds it instead of draining the pad into the controller at
        // the 300-capacity ceiling. Out-of-range sites fall through.
        if (this.bootSitesQueued()
            && (this.creep.store[RESOURCE_ENERGY] || 0) > 0) {
            const site = nearestExtensionSite(this.room, this.creep.pos);
            if (site && this.creep.pos.getRangeTo(site) <= 3) {
                this.creep.build(site);
                return;
            }
        }
        if (bootstrapEconomy(this.room) && !this.canWithdrawHere()
            && !(this.creep.store[RESOURCE_ENERGY] > 0)) {
            // Bootstrap pad ran dry: go find energy instead of parking.
            return this.mobileUpgrading();
        }
        if (!this.container && !this.link) {
            const expectsPad = this.room._upgraderPadExpects && !!this.room.storage;
            if (expectsPad && !padDownFallback(this.room, expectsPad, false)) {
                return this.retireForPadRebuild();
            }
            return this.mobileUpgrading();
        }
        const hasMove = this.creep.hasActiveBodyparts(MOVE);
        if (!hasMove) this.creep.memory.other.noMove = true;
        const other = this.creep.memory.other;
        const canFeed = this.canWithdrawHere();
        const inUpgradeRange = this.creep.pos.getRangeTo(this.room.controller) <= 3;
        const hasEnergy = (this.creep.store[RESOURCE_ENERGY] || 0) > 0;
        // On a stand next to the link or container: wait here when dry instead of reselecting.
        const onSourceStand = this.atWorkStand();
        if (!hasMove && onSourceStand && !hasEnergy && !canFeed) {
            // 0-MOVE on its work stand with an empty pad cannot walk to fetch
            // energy; stay parked and skip dry-fallback / shibMove churn.
            other.dryTicks = 0;
            if (!this.creep.memory.inPosition) this.parkAtStand(this.creep.pos);
            else other.stationary = true;
            return;
        }
        const padHasEnergy = !!((this.link && this.link.store && (this.link.store[RESOURCE_ENERGY] || 0) > 0)
            || (this.container && this.container.store && (this.container.store[RESOURCE_ENERGY] || 0) > 0));
        // Stay in mobile energy sourcing until the creep actually fetches energy,
        // can withdraw here, or an empty pad refills. Otherwise it bounces 1 tile
        // off and back onto the dry pad every PAD_DRY_FALLBACK_TICKS ticks.
        if (other.dryFallbackUntil) {
            const padRefilled = other.dryFallbackEmptyPad && padHasEnergy;
            if (hasEnergy || canFeed || padRefilled || Game.time >= other.dryFallbackUntil) {
                other.dryFallbackUntil = undefined;
                other.dryFallbackEmptyPad = undefined;
            } else {
                return this.mobileUpgrading();
            }
        }
        // Only count dry ticks when already in upgrade range or when the pad
        // itself is empty—never interrupt a creep walking from spawn to a full pad.
        if (!hasEnergy && !canFeed && (inUpgradeRange || !padHasEnergy)) {
            other.dryTicks = (other.dryTicks || 0) + 1;
        } else {
            other.dryTicks = 0;
        }
        if (other.dryTicks >= PAD_DRY_FALLBACK_TICKS) {
            this.creep.memory.inPosition = undefined;
            other.dryTicks = 0;
            other.dryFallbackUntil = Game.time + PAD_DRY_MOBILE_TICKS;
            other.dryFallbackEmptyPad = !padHasEnergy;
            return this.mobileUpgrading();
        }
        // Only the link-adjacent tiles can withdraw. A funnel pack of 20 still
        // upgrades from the other range-3 tiles. Clearing inPosition on !canFeed
        // made those bodies shibMove every tick (up@room:62).
        // A 0-MOVE body cannot step off a blocking stand on its own; unparking it
        // here would spin findUpgradePosition + shibMove every tick.
        const blockingStand = hasMove && this.link && cachedLinkUpgradeStandPenalty(this.room, this.creep.pos) <= -40;
        if (this.creep.memory.inPosition && (!inUpgradeRange || blockingStand || (!onSourceStand && !hasEnergy))) {
            this.creep.memory.inPosition = undefined;
        }
        const standOk = this.creep.memory.inPosition && inUpgradeRange && !blockingStand
            && (hasEnergy || canFeed || onSourceStand);
        if (standOk) {
            this.creep.memory.other.stationary = true;
        } else {
            this.creep.memory.other.stationary = undefined;
            // Already able to work: lock this tile so leftover dest cannot
            // keep a truck. A 0-MOVE body not yet on its work stand must keep
            // its towDestination and simply spend carried energy while waiting.
            if (inUpgradeRange && !blockingStand && (onSourceStand || (hasMove && (hasEnergy || canFeed)))) {
                this.parkAtStand(this.creep.pos);
            } else if (hasMove && (!this.creep.memory.inPosition || standRecheckDue(this.creep) || blockingStand)) {
                const targetPos = this.findUpgradePosition();
                if (targetPos) {
                    if (!this.tryOccupyStand(targetPos)) return;
                } else {
                    const fallback = this.link || this.container;
                    this.creep.shibMove(fallback, {range: 1});
                    if (!inUpgradeRange || (!hasEnergy && !canFeed)) return;
                }
            }
        }

        if (inUpgradeRange && hasEnergy && this.spendHeldNow()) {
            return;
        }

        const result = this.creep.upgradeController(this.room.controller);
        if (result === OK) {
            this.creep.memory.other.stallTicks = 0;
            this.withdraw();
        } else if (result !== ERR_NOT_ENOUGH_RESOURCES && this.noteStandStall()) {
            // Stand keeps failing: it was dropped above; work mobile for a window.
            return this.mobileUpgrading();
        } else if (result === ERR_NOT_IN_RANGE) {
            if (!hasMove) return;
            const stand = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
            if (stand) {
                return this.creep.shibMove(new RoomPosition(stand.x, stand.y, stand.roomName || this.room.name), {range: 0});
            }
            this.creep.shibMove(this.room.controller, {range: 3});
        } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
            this.withdraw();
        }
    }

    /**
     * Counts consecutive failed controller actions on a stand. Once the count
     * reaches PAD_STALL_TICKS, the remembered stand and in-position state are
     * cleared and a mobile window is opened so the next stand pick is fresh.
     * Returns true when the stand was dropped.
     */
    noteStandStall() {
        const other = this.creep.memory.other;
        other.stallTicks = (other.stallTicks || 0) + 1;
        if (other.stallTicks < PAD_STALL_TICKS) return false;
        other.stallTicks = 0;
        other.dryTicks = 0;
        other.stallUntil = Game.time + PAD_STALL_FALLBACK_TICKS;
        this.creep.memory.inPosition = undefined;
        other.stationary = undefined;
        this.rememberStand(undefined);
        return true;
    }

    /** RCL2 bootstrap fallback: never idle while a source can supply energy. */
    harvestBootstrapEnergy() {
        const room = this.room;
        const rcl = (room.controller && room.controller.level) || room.level || 0;
        if (rcl < 2 || !bootstrapEconomy(room)) return false;
        const sources = room.sources || [];
        let best = null;
        let bestRange = Infinity;
        for (let i = 0; i < sources.length; i++) {
            const source = sources[i];
            if (!source || !source.energy) continue;
            const range = this.creep.pos.getRangeTo(source);
            if (range < bestRange) {
                best = source;
                bestRange = range;
            }
        }
        if (!best) return false;
        const result = this.creep.harvest(best);
        if (result === OK) return true;
        if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(best, {range: 1});
            return true;
        }
        return false;
    }

    /**
     * A 0-MOVE upgrader cannot walk to the controller. Ask a hauler to tow it
     * by publishing a tow destination, and clear it once in range. A normal-sized
     * body is protected from culling while TTL > 500, so towing is the only way
     * it becomes useful again. A crawler (MOVE below even the road full-speed
     * ratio) also publishes a tow destination, but returns false so it keeps
     * crawling toward the controller instead of idling for a truck.
     */
    /** Tow onto the picked free stand when one exists, else the pad or controller tile. */
    towTargetPos(pad, ctrl) {
        const stand = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (stand && stand.x != null) {
            return {x: stand.x, y: stand.y, roomName: stand.roomName || this.room.name};
        }
        if (pad) {
            // Pick a free stand once; findUpgradePosition remembers it, so
            // later ticks reuse it without rescanning pad tiles (CPU).
            // Towing to the pad tile itself can never succeed for a link
            // (structure tile) and may be out of controller range for a
            // container. Failed picks are throttled via the creep heap.
            const heap = (typeof global !== 'undefined' && global.creepHeap)
                ? global.creepHeap(this.creep.name) : null;
            const now = (typeof Game !== 'undefined' && Game) ? Game.time : undefined;
            const recentlyFailed = heap && heap.standPickFailTick != null && now != null
                && now - heap.standPickFailTick < 20;
            if (!recentlyFailed) {
                const picked = this.findUpgradePosition();
                if (picked) {
                    return {x: picked.x, y: picked.y, roomName: picked.roomName || this.room.name};
                }
                if (heap && now != null) heap.standPickFailTick = now;
            }
        }
        return pad ? pad.pos : ctrl.pos;
    }

    /**
     * One work-position predicate: in controller range and next to a link
     * or container, on a usable stand. Cheap on purpose: a remembered
     * stand the creep is occupying is trusted (validated when picked,
     * rechecked periodically in stationaryUpgrading); otherwise the tile
     * is validated with link/containerStandValid. Result is cached per
     * creep per tick so tow + parking checks do not revalidate twice.
     * No pad: never at work (mobile/bootstrap path handles it).
     */
    atWorkStand() {
        const creep = this.creep;
        const ctrl = this.room && this.room.controller;
        if (!ctrl || !creep.pos) return false;
        const tick = (typeof Game !== 'undefined' && Game) ? Game.time : undefined;
        const padId = (this.link && this.link.id) || (this.container && this.container.id) || '';
        const key = tick + '|' + creep.pos.x + ',' + creep.pos.y + ','
            + (creep.pos.roomName || this.room.name) + '|' + padId;
        if (creep._atWorkStandKey === key) return creep._atWorkStand;
        let result = false;
        if (creep.pos.getRangeTo(ctrl) <= 3) {
            const stand = creep.memory && (creep.memory.upgradeStandPos || creep.memory.linkUpgradePos);
            const pad = this.link || this.container;
            if (stand && creep.pos.x === stand.x && creep.pos.y === stand.y) {
                result = !!pad && creep.pos.isNearTo(pad);
            } else if (this.link && creep.pos.isNearTo(this.link)) {
                result = this.linkStandValid(creep.pos);
            } else if (this.container && creep.pos.isNearTo(this.container)) {
                result = this.containerStandValid(creep.pos);
            }
        }
        creep._atWorkStandKey = key;
        creep._atWorkStand = result;
        return result;
    }

    requestTowIfImmobile() {
        const ctrl = this.room.controller;
        if (!ctrl) return false;
        const pad = this.link || this.container;
        const inRange = this.creep.pos.getRangeTo(ctrl) <= 3;
        const atWorkPos = this.atWorkStand();
        const moveParts = this.creep.getActiveBodyparts
            ? (this.creep.getActiveBodyparts(MOVE) || 0)
            : (this.creep.hasActiveBodyparts(MOVE) ? 1 : 0);
        if (moveParts > 0) {
            const nonMove = this.creep.getActiveBodyparts
                ? ((this.creep.getActiveBodyparts(WORK) || 0) + (this.creep.getActiveBodyparts(CARRY) || 0))
                : 0;
            if (nonMove > 0 && moveParts * 2 < nonMove && !atWorkPos) {
                const dest = this.towTargetPos(pad, ctrl);
                const cur = this.creep.memory.towDestination;
                if (!cur || cur.x !== dest.x || cur.y !== dest.y || cur.roomName !== dest.roomName) {
                    this.creep.memory.towDestination = {x: dest.x, y: dest.y, roomName: dest.roomName};
                }
            } else if (atWorkPos && this.creep.memory.towDestination) {
                clearTrailerTowState(this.creep);
            }
            return false;
        }
        if (atWorkPos) {
            if (this.creep.memory.towDestination) clearTrailerTowState(this.creep);
            return false;
        }
        const dest = this.towTargetPos(pad, ctrl);
        const cur = this.creep.memory.towDestination;
        if (!cur || cur.x !== dest.x || cur.y !== dest.y || cur.roomName !== dest.roomName) {
            this.creep.memory.towDestination = {x: dest.x, y: dest.y, roomName: dest.roomName};
        }
        // In controller range with carried energy: still upgrade while waiting
        // for the tow onto the pad instead of idling with energy in store.
        if (inRange && (this.creep.store[RESOURCE_ENERGY] || 0) > 0) {
            return false;
        }
        return true;
    }

    mobileUpgrading() {
        if (this.requestTowIfImmobile()) {
            this.creep.memory.other.stationary = undefined;
            this.creep.idleFor(5);
            return;
        }
        const moveParts = this.creep.getActiveBodyparts
            ? (this.creep.getActiveBodyparts(MOVE) || 0)
            : (this.creep.hasActiveBodyparts(MOVE) ? 1 : 0);
        // Bootstrap extension queue first: carried energy builds the RCL2
        // extensions that raise capacity (and thus upgrader WORK), instead
        // of being spent upgrading at the 300-capacity ceiling.
        if (this.bootSitesQueued()
            && (this.creep.store[RESOURCE_ENERGY] || 0) > 0
            && tryBuildExtensionSite(this.creep, this.room)) {
            this.creep.memory.other.stationary = undefined;
            return;
        }
        if (this.creep.store[RESOURCE_ENERGY] > 0) {
            const inRange = this.creep.pos.getRangeTo(this.room.controller) <= 3;
            if (inRange && this.spendHeldNow()) {
                return;
            }
            const result = this.creep.upgradeController(this.room.controller);
            if (result === OK) {
                this.creep.memory.other.stationary = true;
                if (this.canWithdrawHere()) this.withdraw();
            } else if (result === ERR_NOT_IN_RANGE) {
                this.creep.shibMove(this.room.controller, {range: 3});
            } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
                this.creep.memory.other.stationary = undefined;
                this.withdraw();
            }
        } else if (this.canWithdrawHere()) {
            // Adjacent pad feed: withdraw in place instead of pathing to a
            // distant source/container. This lets a mobile bootstrap
            // upgrader work the controller container/link without parking.
            this.creep.memory.other.stationary = undefined;
            this.withdraw();
        } else if (moveParts === 0) {
            // 0-MOVE body waiting for energy or a tow: never chase energy it cannot walk to.
            // No locateEnergy() scan and no shibMove pathfind here; idleFor
            // holds (prototype.creep) so the role is skipped most ticks.
            this.creep.memory.other.stationary = undefined;
            this.creep.idleFor(5);
        } else if (moveParts > 0 && (this.creep.memory.energyDestination || this.creep.locateEnergy())) {
            this.creep.memory.other.stationary = undefined;
            this.creep.withdrawResource();
        } else if (this.link && this.link.store && this.link.store[RESOURCE_ENERGY] > 0) {
            this.creep.memory.other.stationary = undefined;
            this.creep.withdrawResource(this.link);
        } else if (this.container && this.container.store && this.container.store[RESOURCE_ENERGY] > 0) {
            this.creep.memory.other.stationary = undefined;
            this.creep.withdrawResource(this.container);
        } else if (this.harvestBootstrapEnergy()) {
            this.creep.memory.other.stationary = undefined;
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
        const inRange = this.creep.pos.getRangeTo(this.room.controller) <= 3;
        if (occ && !handoff && occ.id !== this.creep.id) {
            if (inRange && this.canWithdrawHere()) {
                this.parkAtStand(this.creep.pos);
                return true;
            }
            if (this.creep.pos.isNearTo(targetPos)) {
                this.noteStandStall();
            }
        }
        if (this.creep.hasActiveBodyparts(MOVE)) {
            this.creep.shibMove(targetPos, {range: 0});
        }
        // Upgrading and moving are compatible in the same tick: do not skip
        // spending carried energy while stepping onto the stand.
        return inRange && (this.creep.store[RESOURCE_ENERGY] || 0) > 0;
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
            const blocking = this.link && cachedLinkUpgradeStandPenalty(this.room, pos) <= -40;
            const occ = !this.creep.pos.isEqualTo(pos) && pos.checkForCreep && pos.checkForCreep();
            const handoff = occ && (occ.id === this.creep.memory.towCreep
                || (occ.memory && occ.memory.trailer === this.creep.id));
            const blockedByOther = !!(occ && !handoff && occ.id !== this.creep.id);
            if (!blocking && !blockedByOther && (this.linkStandValid(pos) || this.containerStandValid(pos))) {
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
