const profiler = require("tools.profiler");
const {isControllerAreaLink} = require('planUtils');
const {
    upgraderFeedWorkCap,
    usableEnergyState,
    RCL8_CONTROLLER_LINK_MIN,
    rcl8ControllerLinkTarget, rcl8SteerHarvestToController, rcl8SurplusUpgradeWork,
} = require('spawnFlow');
const {isFunnelRoom} = require('module.colonyProfile');

const CONTROLLER_LINK_RANGE = 3;
const UPGRADER_STARVE_THRESHOLD = 0.65;
const HUB_OVERFLOW_RATIO = 0.85;
const HUB_DRIP_MIN = 400;
const CONTROLLER_FEED_TICKS = 40;
const CONTROLLER_DRIP_MIN = 100;
// 3% tax + 1-tick cooldown makes a 10-energy send worse than waiting to batch.
const LINK_SEND_MIN = 200;
// Working stock for the fastfill battery. Leave headroom for a 200 send.
const BATTERY_LINK_TARGET = 600;

// Heap-only cache for isControllerAreaLink. Keyed by the room's plan object, so a
// new plan object drops the cache. Resets on global reset.
const controllerAreaCache = new WeakMap();

function cachedControllerAreaLink(link, room) {
    const plan = room.memory && room.memory.plan;
    if (!plan || typeof plan !== 'object') return !!isControllerAreaLink(link, room);
    let byKey = controllerAreaCache.get(plan);
    if (!byKey) {
        byKey = new Map();
        controllerAreaCache.set(plan, byKey);
    }
    const key = `${room.name}|${link.id}|${room.memory.hubLink || ''}`;
    let hit = byKey.get(key);
    if (hit === undefined) {
        hit = !!isControllerAreaLink(link, room);
        byKey.set(key, hit);
    }
    return hit;
}

function hungriestSquareLink(links) {
    if (!links || !links.length) return null;
    let best = null;
    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (!link || !link.store) continue;
        const energy = link.store.getUsedCapacity(RESOURCE_ENERGY);
        const free = link.store.getFreeCapacity(RESOURCE_ENERGY);
        if (!best || energy < best.energy) best = {link, energy, free};
    }
    return best;
}

function linkSendWorth(amount, urgent) {
    if (!(amount > 0)) return false;
    if (amount >= LINK_SEND_MIN) return true;
    return !!(urgent && amount >= CONTROLLER_DRIP_MIN);
}

/**
 * Active source links with nowhere to send. Any hub, controller, or battery
 * receiver in the room covers them. With none, the link count is the need,
 * so the planner sees a real missing structure instead of "nothing missing".
 */
function sourceReceiverGap(sourceLinks, hubLink, controllerLink, batteryLink) {
    if (!sourceLinks || !sourceLinks.length) return 0;
    if (hubLink || controllerLink || batteryLink) return 0;
    return sourceLinks.length;
}

function getUpgradeWork(room) {
    const diag = room.energyDiag;
    if (diag && diag.upgradeExpense > 0) return diag.upgradeExpense;

    let work = 0;
    for (const c of room.myCreeps) {
        if (c.memory.role === 'upgrader') work += c.getActiveBodyparts(WORK);
    }
    return Math.max(work, 1);
}

function linkCapacity() {
    return typeof LINK_CAPACITY === 'number' ? LINK_CAPACITY : 800;
}

/**
 * How much energy the controller link should hold.
 * RCL8 maintenance is a fixed batch: a 1-WORK body cannot justify scale-by-WORK
 * (it lands under the link send minimum). A surplus body scales the batch.
 * A leftover fat body drops to the drip minimum so harvest is not steered
 * into GCL. RCL7 below target stays capped. Pre-RCL7 is uncapped.
 */
function scaledControllerTarget(room, upgradeWork) {
    const cap = linkCapacity();
    const full = Math.min(cap, Math.max(1, upgradeWork) * CONTROLLER_FEED_TICKS);
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    if (rcl >= 8) return Math.min(cap, rcl8ControllerLinkTarget(room, upgradeWork));
    const feedCap = upgraderFeedWorkCap(room);
    const feedWork = feedCap ? Math.min(upgradeWork, feedCap) : upgradeWork;
    return Math.min(full, Math.max(CONTROLLER_DRIP_MIN, feedWork * CONTROLLER_FEED_TICKS));
}

function buildLinkPolicy(room, hubLink, controllerLink) {
    const energyInfo = room.energyInfo;
    const upgraderDuty = (energyInfo && typeof energyInfo.upgraderDuty === 'number') ? energyInfo.upgraderDuty : 1;
    const upgradeWork = getUpgradeWork(room);
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const controllerTarget = scaledControllerTarget(room, upgradeWork);
    const controllerMin = rcl >= 8
        ? Math.min(controllerTarget, RCL8_CONTROLLER_LINK_MIN)
        : Math.max(CONTROLLER_DRIP_MIN, Math.floor(controllerTarget * 0.25));
    const hubEnergy = hubLink ? hubLink.store.getUsedCapacity(RESOURCE_ENERGY) : 0;
    const hubFill = hubLink ? hubEnergy / linkCapacity() : 0;
    const controllerEnergy = controllerLink ? controllerLink.store.getUsedCapacity(RESOURCE_ENERGY) : 0;
    const upgraderStarved = upgraderDuty < UPGRADER_STARVE_THRESHOLD;
    // Liquid grade. Battery wealth must not steer a link send into the controller.
    const energyState = usableEnergyState(room) || 0;
    const isStockpiling = rcl >= 8 && energyState >= 3;
    const needsControllerDrip = !!controllerLink && controllerEnergy < controllerMin;
    const downgradeTicks = room.controller && room.controller.ticksToDowngrade;
    const downgradeRisk = rcl === 8 && downgradeTicks
        && typeof CONTROLLER_DOWNGRADE !== 'undefined'
        && downgradeTicks < CONTROLLER_DOWNGRADE[8] * 0.25;
    const rebuildOn = !!(room.memory && room.memory.rebuild && room.memory.rebuild.on);
    const funnel = isFunnelRoom(room);
    const dumpToController = rcl < 8 && energyState >= 2;
    const spendingGpl = rcl >= 8 && rcl8SurplusUpgradeWork(room) > 1;

    return {
        upgraderDuty,
        controllerTarget,
        controllerMin,
        hubFill,
        controllerEnergy,
        upgraderStarved,
        isStockpiling,
        energyState,
        hubSaturated: hubFill >= HUB_OVERFLOW_RATIO,
        needsControllerDrip,
        dumpToController,
        spendingGpl,
        rebuildOn,
        // RCL8 maintenance is downgrade prevention and is not gated on spare
        // income. Surplus spend is a separate flag, off while a funnel room exists.
        maintainController: rcl >= 8,
        steerHarvestToController: rcl >= 8 && rcl8SteerHarvestToController({
            needsDrip: needsControllerDrip,
            surplus: spendingGpl,
            upgradeWork,
        }),
        allowHubToController: (rcl >= 8 && (needsControllerDrip || spendingGpl)) ||
            downgradeRisk ||
            funnel ||
            dumpToController ||
            (rcl < 8 && needsControllerDrip),
        allowControllerOverflow: isStockpiling && hubFill >= HUB_OVERFLOW_RATIO && upgraderStarved,
        recycleControllerSurplus: controllerEnergy > controllerTarget && (
            rcl >= 8 || (!funnel && energyState < 2)
        ),
    };
}

class LinkControl {
    constructor() {
    }

    run(room) {
        if (!(room.links && room.links.length)) return;
        if (Game.time % 2 !== 0 && !room.memory.linkCooldown) return;

        const allLinks = room.links.filter(l => l.isActive());
        if (!allLinks.length) {
            room.memory.linkCooldown = undefined;
            return;
        }

        const {hubLink, controllerLink, batteryLink, squareLinks} = this.resolveSpecialLinks(room, allLinks);

        if (!allLinks.some(l => l.store[RESOURCE_ENERGY] > 0)) {
            room.memory.linkCooldown = undefined;
            return;
        }
        room.memory.linkCooldown = true;

        const policy = buildLinkPolicy(room, hubLink, controllerLink);

        let hubFreeRemaining = hubLink ? hubLink.store.getFreeCapacity(RESOURCE_ENERGY) : 0;
        let hubBusy = false;
        let hubInboundThisTick = false;

        if (controllerLink && !controllerLink.cooldown && hubLink && !hubLink.cooldown &&
            policy.recycleControllerSurplus &&
            hubFreeRemaining > 0) {
            const surplus = Math.max(0, policy.controllerEnergy - policy.controllerTarget);
            const send = Math.min(surplus, hubFreeRemaining);
            if (linkSendWorth(send, false) && controllerLink.transferEnergy(hubLink, send) === OK) {
                hubFreeRemaining = hubLink.store.getFreeCapacity(RESOURCE_ENERGY);
                hubBusy = true;
                hubInboundThisTick = true;
            }
        }

        const hubHeld = hubLink ? hubLink.store.getUsedCapacity(RESOURCE_ENERGY) : 0;
        // Maintenance refills are often one batch under a full link. The stockpile
        // drip minimum would drop those on the floor and the upgrader would idle.
        const hubMin = (policy.spendingGpl || (policy.maintainController && policy.needsControllerDrip))
            ? RCL8_CONTROLLER_LINK_MIN
            : HUB_DRIP_MIN;
        const wantControllerFill = policy.needsControllerDrip || policy.dumpToController || policy.spendingGpl;
        // A dry controller link leaves the upgrader at 0 energy. A hub holding
        // less than hubMin used to never refill it; a drip-sized batch still can.
        const controllerDry = !!controllerLink && policy.controllerEnergy < CONTROLLER_DRIP_MIN;
        if (!hubBusy && controllerLink && hubLink && !hubLink.cooldown &&
            policy.allowHubToController &&
            wantControllerFill &&
            hubHeld >= (controllerDry ? Math.min(hubMin, CONTROLLER_DRIP_MIN) : hubMin) &&
            controllerLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            const remaining = Math.max(0, policy.controllerTarget - policy.controllerEnergy);
            const send = Math.min(
                hubHeld,
                controllerLink.store.getFreeCapacity(RESOURCE_ENERGY),
                remaining
            );
            if (linkSendWorth(send, policy.needsControllerDrip) && hubLink.transferEnergy(controllerLink, send) === OK) {
                hubFreeRemaining = hubLink.store.getFreeCapacity(RESOURCE_ENERGY);
                hubBusy = true;
            }
        }

        const receivers = (squareLinks && squareLinks.length) ? squareLinks
            : (batteryLink ? [batteryLink] : []);
        let hungriest = hungriestSquareLink(receivers);
        let batteryLinkLive = hungriest ? hungriest.link : batteryLink;
        let batteryEnergy = hungriest ? hungriest.energy : 0;
        let batteryFree = hungriest ? hungriest.free : 0;
        const controllerFed = !controllerLink || (!policy.needsControllerDrip
            && policy.controllerEnergy >= policy.controllerMin);
        // Hub tops square-center links only after the controller drip is safe.
        // Fillers still withdraw from containers while a link is catching up.
        if (!hubBusy && hungriest && hubLink && !hubLink.cooldown && controllerFed
            && hungriest.free > 0 && hungriest.energy < BATTERY_LINK_TARGET) {
            const heldNow = hubLink.store.getUsedCapacity(RESOURCE_ENERGY);
            const keep = hubMin;
            const send = Math.min(
                Math.max(0, heldNow - keep),
                hungriest.free,
                BATTERY_LINK_TARGET - hungriest.energy
            );
            if (linkSendWorth(send, false) && hubLink.transferEnergy(hungriest.link, send) === OK) {
                hubFreeRemaining = hubLink.store.getFreeCapacity(RESOURCE_ENERGY);
                hungriest.free = Math.max(0, hungriest.free - send);
                hungriest.energy += send;
                batteryEnergy = hungriest.energy;
                batteryFree = hungriest.free;
                batteryLinkLive = hungriest.link;
                hubBusy = true;
            }
        }

        const squareIds = Object.create(null);
        if (room.memory.batteryLink) squareIds[room.memory.batteryLink] = 1;
        const memSquares = room.memory.squareLinks;
        if (memSquares) {
            for (let i = 0; i < memSquares.length; i++) squareIds[memSquares[i]] = 1;
        }
        for (let i = 0; i < receivers.length; i++) {
            if (receivers[i] && receivers[i].id) squareIds[receivers[i].id] = 1;
        }
        // Gap and missing-hub need are computed before source routing so the
        // fallback below and the room memory flags agree on this tick.
        const unroutedSources = allLinks.filter(l =>
            l.id !== room.memory.hubLink &&
            l.id !== room.memory.controllerLink &&
            !squareIds[l.id]);
        const receiverGap = sourceReceiverGap(unroutedSources, hubLink, controllerLink, batteryLink);
        policy.receiverGap = receiverGap;
        policy.rebuildNoHub = !!(policy.rebuildOn && !hubLink);
        room.memory.linkReceiverGap = receiverGap > 0 ? receiverGap : undefined;
        room.memory.linkHubMissing = policy.rebuildNoHub ? 1 : undefined;

        const sourceLinks = allLinks.filter(l =>
            l.id !== room.memory.hubLink &&
            l.id !== room.memory.controllerLink &&
            !squareIds[l.id] &&
            !l.cooldown &&
            l.store[RESOURCE_ENERGY] > 0
        ).sort((a, b) => b.store[RESOURCE_ENERGY] - a.store[RESOURCE_ENERGY]);

        let controllerFreeRemaining = controllerLink ? controllerLink.store.getFreeCapacity(RESOURCE_ENERGY) : 0;
        const cap = linkCapacity();
        for (const link of sourceLinks) {
            hungriest = hungriestSquareLink(receivers);
            batteryLinkLive = hungriest ? hungriest.link : batteryLink;
            batteryEnergy = hungriest ? hungriest.energy : batteryEnergy;
            batteryFree = hungriest ? hungriest.free : batteryFree;
            let target = this.pickSourceDestination(link, controllerLink, hubLink, room, policy, {
                hubFreeRemaining,
                controllerFreeRemaining,
                allowHubInbound: !hubInboundThisTick && !hubBusy,
                batteryLink: batteryLinkLive,
                batteryFreeRemaining: batteryFree,
                allowBattery: controllerFed && batteryEnergy < BATTERY_LINK_TARGET,
            });
            if (!target) continue;
            const amount = link.store[RESOURCE_ENERGY];
            let sendAmount = amount;
            if (target === hubLink) sendAmount = Math.min(amount, hubFreeRemaining);
            else if (target === controllerLink) {
                const cUsed = cap - controllerFreeRemaining;
                sendAmount = Math.min(amount, controllerFreeRemaining,
                    Math.max(0, policy.controllerTarget - cUsed));
            } else if (target === batteryLinkLive) {
                sendAmount = Math.min(amount, batteryFree,
                    Math.max(0, BATTERY_LINK_TARGET - batteryEnergy));
            }
            const urgent = target === controllerLink && policy.needsControllerDrip;
            if (!linkSendWorth(sendAmount, urgent)) {
                if (target !== controllerLink || hubInboundThisTick || hubBusy
                    || !hubLink || hubLink.id === link.id || !(hubFreeRemaining > 0)) continue;
                target = hubLink;
                sendAmount = Math.min(amount, hubFreeRemaining);
                if (!linkSendWorth(sendAmount, false)) continue;
            }
            if (link.transferEnergy(target, sendAmount) !== OK) continue;
            if (target === hubLink) {
                hubInboundThisTick = true;
                hubFreeRemaining = Math.max(0, hubFreeRemaining - sendAmount);
            } else if (target === controllerLink) {
                controllerFreeRemaining = Math.max(0, controllerFreeRemaining - sendAmount);
            } else if (hungriest && target === hungriest.link) {
                hungriest.free = Math.max(0, hungriest.free - sendAmount);
                hungriest.energy += sendAmount;
                batteryFree = hungriest.free;
                batteryEnergy = hungriest.energy;
            }
        }
    }

    pickSourceDestination(link, controllerLink, hubLink, room, policy, options = {}) {
        const cFree = options.controllerFreeRemaining != null
            ? options.controllerFreeRemaining
            : (controllerLink ? controllerLink.store.getFreeCapacity(RESOURCE_ENERGY) : 0);
        const hFree = options.hubFreeRemaining != null
            ? options.hubFreeRemaining
            : (hubLink ? hubLink.store.getFreeCapacity(RESOURCE_ENERGY) : 0);
        const cap = linkCapacity();
        const cUsed = controllerLink ? cap - cFree : 0;
        const allowHubInbound = options.allowHubInbound !== false;
        const hubFill = hubLink ? (cap - hFree) / cap : 0;
        const hubSaturated = hubFill >= HUB_OVERFLOW_RATIO;
        const canSendToHub = allowHubInbound && hubLink && hubLink.id !== link.id && hFree > 0;
        const canSendToController = controllerLink && cFree > 0 && cUsed < policy.controllerTarget;
        const batteryLink = options.batteryLink;
        const bFree = options.batteryFreeRemaining != null
            ? options.batteryFreeRemaining
            : (batteryLink ? batteryLink.store.getFreeCapacity(RESOURCE_ENERGY) : 0);
        const canSendToBattery = options.allowBattery !== false
            && batteryLink && batteryLink.id !== link.id && bFree > 0;

        const rcl = (room.controller && room.controller.level) || room.level || 0;
        const energyState = policy.energyState != null ? policy.energyState : (room.energyState || 0);
        // No hub bound during a rebuild: source links must still drain. The
        // controller link, then the battery, take the energy until the hub exists.
        if (policy.rebuildNoHub) {
            if (canSendToController) return controllerLink;
            if (canSendToBattery) return batteryLink;
        }
        // Harvested energy goes straight to the controller while the standing
        // buffer is low. A hop through the hub arrives a tick later, and once
        // the buffer is full that hop is warehouse stock.
        if (rcl >= 8 && policy.steerHarvestToController && canSendToController) return controllerLink;

        if (!energyState && rcl >= 8) {
            if (canSendToHub) return hubLink;
            return canSendToController ? controllerLink : null;
        }

        if (rcl < 8) {
            // Pre-RCL7: harvest fills the work buffer, overflow is the stockpile.
            // RCL7 below target still drips then stores so the RCL8 pile can form.
            if (energyState >= 2 || rcl < 7) {
                if (canSendToController) return controllerLink;
                if (canSendToHub) return hubLink;
                return canSendToBattery ? batteryLink : null;
            }
            // RCL7 below target: keep a drip so praising does not stall, then storage.
            if (canSendToController && policy.needsControllerDrip) return controllerLink;
            if (canSendToHub && !hubSaturated) return hubLink;
            if (canSendToController) return controllerLink;
            if (canSendToHub) return hubLink;
            return canSendToBattery ? batteryLink : null;
        }

        if (energyState < 2) {
            if (canSendToHub) return hubLink;
            return canSendToController ? controllerLink : null;
        }

        if (canSendToHub && !hubSaturated) return hubLink;

        if (policy.allowControllerOverflow && canSendToController) return controllerLink;
        if (policy.upgraderStarved && canSendToController) return controllerLink;

        if (canSendToHub) return hubLink;
        if (canSendToBattery) return batteryLink;
        if (policy.isStockpiling) return null;
        return canSendToController ? controllerLink : null;
    }

    resolveSpecialLinks(room, links) {
        if (room.memory.hubLink && !Game.getObjectById(room.memory.hubLink)) {
            delete room.memory.hubLink;
        }
        if (room.memory.controllerLink && !Game.getObjectById(room.memory.controllerLink)) {
            delete room.memory.controllerLink;
        }
        if (room.memory.batteryLink && !Game.getObjectById(room.memory.batteryLink)) {
            delete room.memory.batteryLink;
        }
        // Bind hub before controller discovery so a near-hub receiver is not
        // claimed as controllerLink (isControllerAreaLink keys off this id).
        let hubLink = Game.getObjectById(room.memory.hubLink);
        if (!hubLink || hubLink.structureType !== STRUCTURE_LINK || !hubLink.store) {
            try {
                require('planEconomy').bindHubLinkMemory(room);
            } catch (e) { /* ignore */
            }
            hubLink = Game.getObjectById(room.memory.hubLink);
        }

        let controllerLink = Game.getObjectById(room.memory.controllerLink);
        if (controllerLink && room.controller &&
            (controllerLink.pos.getRangeTo(room.controller) > CONTROLLER_LINK_RANGE
                || !cachedControllerAreaLink(controllerLink, room))) {
            delete room.memory.controllerLink;
            controllerLink = undefined;
        }

        if (!controllerLink && room.controller) {
            const candidates = room.controller.pos.findInRange(links, CONTROLLER_LINK_RANGE)
                .filter(l => l.isActive() && cachedControllerAreaLink(l, room))
                .sort((a, b) => a.pos.getRangeTo(room.controller) - b.pos.getRangeTo(room.controller));
            if (candidates.length) {
                room.memory.controllerLink = candidates[0].id;
                controllerLink = candidates[0];
            } else {
                delete room.memory.controllerLink;
            }
        }

        let squareLinks = [];
        try {
            squareLinks = require('planEconomy').bindSquareLinkMemory(room) || [];
        } catch (e) { /* ignore */
        }
        if (!squareLinks.length) {
            const mem = room.memory.squareLinks;
            if (mem && mem.length) {
                for (let i = 0; i < mem.length; i++) {
                    const found = Game.getObjectById(mem[i]);
                    if (found && found.structureType === STRUCTURE_LINK && found.store) {
                        squareLinks.push(found);
                    }
                }
            }
        }
        if (!squareLinks.length && room.memory.batteryLink) {
            const one = Game.getObjectById(room.memory.batteryLink);
            if (one && one.structureType === STRUCTURE_LINK && one.store) squareLinks.push(one);
        }
        const hubId = hubLink && hubLink.id;
        const controllerId = controllerLink && controllerLink.id;
        squareLinks = squareLinks.filter(l => l && l.id !== hubId && l.id !== controllerId);
        const batteryLink = squareLinks.length ? squareLinks[0] : undefined;
        if (batteryLink) room.memory.batteryLink = batteryLink.id;
        else if (room.memory.batteryLink && !Game.getObjectById(room.memory.batteryLink)) {
            delete room.memory.batteryLink;
        }

        return {hubLink, controllerLink, batteryLink, squareLinks};
    }
}

profiler.registerClass(LinkControl, 'LinkControl');
module.exports = LinkControl;
module.exports.BATTERY_LINK_TARGET = BATTERY_LINK_TARGET;
module.exports.sourceReceiverGap = sourceReceiverGap;
