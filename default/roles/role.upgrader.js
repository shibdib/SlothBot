/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {planUpgraderNeed} = require('bodyEconomic');
const {liveControllerLink, roomExpectsUpgradePad} = require('bodyHelpers');
const {
    pickLinkUpgradeStand,
    pickContainerUpgradeStand,
    linkUpgradeStandPenalty,
    hasSharedSourceControllerLink,
} = require('planUtils');

const RETIRE_INTERVAL = 10;
const SURPLUS_GRACE = 50;
const retireCache = {};
const retireBuiltAt = {};

function standRecheckDue(creep) {
    const n = creep.name;
    let h = 0;
    for (let i = 0; i < n.length; i++) h = (h + n.charCodeAt(i) * (i + 1)) | 0;
    return (Game.time + (h >>> 0)) % 100 === 0;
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
    const over = pack.length > plan.count;
    let hasLeftover = false;
    if (over) {
        for (let i = 0; i < pack.length; i++) {
            const w = pack[i].getActiveBodyparts(WORK);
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
        pack.sort((a, b) => {
            const dw = b.getActiveBodyparts(WORK) - a.getActiveBodyparts(WORK);
            if (dw) return dw;
            return (b.ticksToLive || 0) - (a.ticksToLive || 0);
        });
        for (let i = plan.count; i < pack.length; i++) cull[pack[i].id] = true;
    }
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const stored = (room.rawEnergy || 0) > 1000;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    const state = {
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

class RoleUpgrader {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.container = global.resolveControllerContainer(this.room);
        this.link = liveControllerLink(this.room);
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.housekeeping()) return;
        if (!this.creep.memory.other) this.creep.memory.other = {};
        const canStation = !!(this.link || this.container);
        const expectsPad = roomExpectsUpgradePad(this.room);
        const noMove = this.creep.memory.other.noMove || !this.creep.hasActiveBodyparts(MOVE);
        if (canStation && noMove) {
            this.stationaryUpgrading();
        } else if (!canStation && expectsPad) {
            // Pad is down. Do not haul as a moving upgrader — drones rebuild
            // the container/link and cover downgrade. Recycle this slot.
            this.retireForPadRebuild();
        } else if (!canStation && noMove) {
            this.creep.recycleCreep();
        } else {
            this.mobileUpgrading();
        }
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
        if ((this.creep.ticksToLive || 1500) < 200) return false;
        const state = getUpgraderRetireState(this.room);
        if (state.cull[this.creep.id]) return true;
        // Reboot leftovers (2–3W) only, and only once a full body is live.
        // Suiciding the only parked upgrader the tick spawn fill hits 85%
        // is the RCL7 "upgrade a few ticks then die" loop.
        const work = this.creep.getActiveBodyparts(WORK);
        return !!(state.cullReboot && work <= 4 && state.bestLiveWork > work);
    }

    retireForPadRebuild() {
        const controller = this.room.controller;
        const inRange = controller && this.creep.pos.getRangeTo(controller) <= 3;
        if (this.creep.store[RESOURCE_ENERGY] > 0 && inRange) {
            this.creep.upgradeController(controller);
            return;
        }
        // Spawn already dropped the slot while the pad is down. Killing a
        // 0-MOVE that can still praise (or be towed to range) just opens a gap.
        if (!this.creep.hasActiveBodyparts(MOVE)) {
            if (!inRange && controller) this.creep.shibMove(controller, {range: 3});
            return;
        }
        this.creep.recycleCreep();
    }

    stationaryUpgrading() {
        if (!this.container && !this.link) {
            return this.retireForPadRebuild();
        }
        this.creep.memory.other.stationary = true;
        this.creep.memory.other.noMove = true;
        const canFeed = this.canWithdrawHere();
        const inUpgradeRange = this.creep.pos.getRangeTo(this.room.controller) <= 3;
        const hasEnergy = (this.creep.store[RESOURCE_ENERGY] || 0) > 0;
        // Only the link-adjacent tiles can withdraw. A funnel pack of 20 still
        // upgrades from the other range-3 tiles. Clearing inPosition on !canFeed
        // made those bodies shibMove every tick (up@room:62).
        if (this.creep.memory.inPosition && !inUpgradeRange) {
            this.creep.memory.inPosition = undefined;
        }
        if (this.creep.memory.inPosition && !hasEnergy && !canFeed) {
            this.creep.memory.inPosition = undefined;
        }
        // Handle getting in place. Re-pick immediately when parked on the
        // harvest pad / hub-access tile of a shared controller/source link.
        const blockingStand = this.link && linkUpgradeStandPenalty(this.room, this.creep.pos) <= -40;
        const standOk = this.creep.memory.inPosition && inUpgradeRange && !blockingStand
            && (hasEnergy || canFeed);
        if (!standOk && (!this.creep.memory.inPosition || standRecheckDue(this.creep) || blockingStand)) {
            if (!this.link && this.container) {
                const targetPos = this.findContainerUpgradePosition();
                if (targetPos) {
                    if (!this.tryOccupyStand(targetPos)) return;
                } else if (canFeed && inUpgradeRange) {
                    this.creep.memory.inPosition = true;
                } else {
                    return this.creep.shibMove(this.container, {range: 1});
                }
            } else if (this.link && (!this.container || hasSharedSourceControllerLink(this.room))) {
                const targetPos = this.findLinkUpgradePosition();
                if (targetPos) {
                    if (!this.tryOccupyStand(targetPos)) return;
                } else if (this.creep.pos.isNearTo(this.link) && inUpgradeRange && !blockingStand) {
                    this.creep.memory.inPosition = true;
                } else {
                    return this.creep.shibMove(this.link, {range: 1});
                }
            } else if (this.container && this.link) {
                if (this.creep.pos.isEqualTo(this.container.pos) || this.creep.pos.isNearTo(this.link)) this.creep.memory.inPosition = true;
                else if (!this.container.pos.checkForCreep()) return this.creep.shibMove(this.container, {range: 0});
                else return this.creep.shibMove([this.container, this.link], {range: 1});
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
            for (let i = 0; i < creeps.length; i++) {
                const c = creeps[i];
                if (!c || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
                const p = c.memory.upgradeStandPos || c.memory.linkUpgradePos;
                if (p) taken[`${p.x}_${p.y}`] = true;
                else if (c.memory.inPosition) taken[`${c.pos.x}_${c.pos.y}`] = true;
            }
            room._upgraderTaken = taken;
            room._upgraderTakenTick = Game.time;
        }
        const copy = Object.assign({}, room._upgraderTaken);
        const mine = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (mine) delete copy[`${mine.x}_${mine.y}`];
        else if (this.creep.memory.inPosition) delete copy[`${this.creep.pos.x}_${this.creep.pos.y}`];
        return copy;
    }

    rememberStand(pos) {
        if (!pos) {
            this.creep.memory.upgradeStandPos = undefined;
            this.creep.memory.linkUpgradePos = undefined;
            return;
        }
        const rec = {x: pos.x, y: pos.y, roomName: pos.roomName};
        this.creep.memory.upgradeStandPos = rec;
        this.creep.memory.linkUpgradePos = rec;
    }

    canWithdrawHere() {
        if (this.container && (this.creep.pos.isEqualTo(this.container.pos) || this.creep.pos.isNearTo(this.container))) {
            return true;
        }
        return !!(this.link && this.creep.pos.isNearTo(this.link));
    }

    tryOccupyStand(targetPos) {
        if (!targetPos) return false;
        if (this.creep.pos.isEqualTo(targetPos)) {
            this.creep.memory.inPosition = true;
            return true;
        }
        const occ = targetPos.checkForCreep && targetPos.checkForCreep();
        const handoff = occ && (occ.id === this.creep.memory.towCreep
            || (occ.memory && occ.memory.trailer === this.creep.id));
        if (occ && !handoff && occ.id !== this.creep.id
            && this.creep.pos.getRangeTo(this.room.controller) <= 3
            && this.canWithdrawHere()) {
            this.rememberStand(this.creep.pos);
            this.creep.memory.inPosition = true;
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

    findLinkUpgradePosition() {
        const taken = this.collectTakenStands();
        const existing = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (existing && !taken[`${existing.x}_${existing.y}`]) {
            const pos = new RoomPosition(existing.x, existing.y, existing.roomName || this.room.name);
            if (this.link && pos.isNearTo(this.link) && pos.getRangeTo(this.room.controller) <= 3
                && !pos.checkForWall() && !pos.checkForObstacleStructure()) {
                this.rememberStand(pos);
                return pos;
            }
        }
        const picked = pickLinkUpgradeStand(this.room, this.link, taken);
        if (picked) {
            this.rememberStand(picked);
            return picked;
        }
        this.rememberStand(undefined);
        return undefined;
    }

    findContainerUpgradePosition() {
        const taken = this.collectTakenStands();
        const existing = this.creep.memory.upgradeStandPos || this.creep.memory.linkUpgradePos;
        if (existing && !taken[`${existing.x}_${existing.y}`]) {
            const pos = new RoomPosition(existing.x, existing.y, existing.roomName || this.room.name);
            if (this.containerStandValid(pos)) {
                this.rememberStand(pos);
                return pos;
            }
        }
        const picked = pickContainerUpgradeStand(this.room, this.container, taken);
        if (picked) {
            this.rememberStand(picked);
            return picked;
        }
        this.rememberStand(undefined);
        return undefined;
    }

    withdraw() {
        if (this.link && this.link.store && this.creep.pos.isNearTo(this.link) && this.link.store[RESOURCE_ENERGY] > 0) {
            return this.creep.withdraw(this.link, RESOURCE_ENERGY);
        } else if (this.container && this.container.store && this.creep.pos.isNearTo(this.container) && this.container.store[RESOURCE_ENERGY] > 0) {
            return this.creep.withdraw(this.container, RESOURCE_ENERGY);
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