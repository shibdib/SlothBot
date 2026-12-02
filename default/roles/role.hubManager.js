/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * 0-MOVE bunker/dynamic-center balancer. Spawns onto hub (0,0) once the
 * hub link is built and never walks. Slot requires adjacent storage, hub
 * link, and spawn (terminal too if one exists). Renews in place unless the
 * body is under the 16-CARRY target. Owns hub-link drain, RCL<8 stockpile dump
 * into the controller link, RCL8 controller maintenance, adjacent spawns,
 * storage↔terminal warehouse (energy, minerals, batteries) when a terminal
 * exists, and surplus nuker / power-spawn energy when those structures are
 * in range. Dynamic rooms often place nuker and power spawn off the hub;
 * skip those feeds instead of walking.
 */

const profiler = require('tools.profiler');
const {
    roomCanFillNuker, roomCanAffordNukerEnergy, roomCanProcessPower, noteNukerEnergyDeposit,
    towerFillFloor, rcl8HubShouldStage,
} = require('spawnFlow');
const RoleLabTech = require('role.labTech');
const {hubManagerNeedsBiggerBody} = require('bodyEconomic');
const {terminalEnergyFloor} = require('bodyHelpers');

const HUB_RENEW_START = 400;
const HUB_RENEW_TARGET = CREEP_LIFE_TIME - 50;
// Working stock left in storage/terminal so controller drip cannot empty the room.
const CONTROLLER_FEED_FLOOR = 10000;
const HUB_ADJ_TTL = 100;

function adjacentTo(creep, obj) {
    return !!(creep && obj && obj.pos && creep.pos.isNearTo(obj));
}

function scanHubAdj(creep, other, pos) {
    other.hubX = pos.x;
    other.hubY = pos.y;
    other.hubAdj = Game.time;
    const spawns = [];
    const exts = [];
    const towers = [];
    other.hubPower = undefined;
    other.hubNuker = undefined;
    const room = creep.room;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            const structs = room.lookForAt(LOOK_STRUCTURES, x, y);
            if (!structs) continue;
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                if (!s || !s.id) continue;
                switch (s.structureType) {
                    case STRUCTURE_SPAWN:
                        spawns.push(s.id);
                        break;
                    case STRUCTURE_EXTENSION:
                        exts.push(s.id);
                        break;
                    case STRUCTURE_TOWER:
                        towers.push(s.id);
                        break;
                    case STRUCTURE_POWER_SPAWN:
                        other.hubPower = s.id;
                        break;
                    case STRUCTURE_NUKER:
                        other.hubNuker = s.id;
                        break;
                    default:
                        break;
                }
            }
        }
    }
    other.hubSpawns = spawns;
    other.hubExts = exts;
    other.hubTowers = towers;
}

function hubAdj(creep) {
    const other = creep.memory.other || (creep.memory.other = {});
    const pos = creep.pos;
    if (other.hubAdj && other.hubX === pos.x && other.hubY === pos.y
        && other.hubAdj + HUB_ADJ_TTL > Game.time) {
        return other;
    }
    scanHubAdj(creep, other, pos);
    return other;
}

function liveAdj(creep, ids) {
    if (!ids || !ids.length) return [];
    const out = [];
    let missing = false;
    for (let i = 0; i < ids.length; i++) {
        const s = Game.getObjectById(ids[i]);
        if (!s) {
            missing = true;
            continue;
        }
        out.push(s);
    }
    if (missing) {
        const other = creep.memory.other;
        if (other) other.hubAdj = 0;
    }
    return out;
}

function hubLive(creep) {
    if (creep._hubLiveTick === Game.time && creep._hubLive) return creep._hubLive;
    const adj = hubAdj(creep);
    const mem = creep.room && creep.room.memory;
    creep._hubLive = {
        spawns: liveAdj(creep, adj.hubSpawns),
        exts: liveAdj(creep, adj.hubExts),
        towers: liveAdj(creep, adj.hubTowers),
        power: adj.hubPower ? Game.getObjectById(adj.hubPower) : null,
        nuker: adj.hubNuker ? Game.getObjectById(adj.hubNuker) : null,
        hubLink: mem && mem.hubLink ? Game.getObjectById(mem.hubLink) : null,
        controllerLink: mem && mem.controllerLink ? Game.getObjectById(mem.controllerLink) : null,
    };
    creep._hubLiveTick = Game.time;
    return creep._hubLive;
}

function idleAdjacentSpawn(creep) {
    const spawns = hubLive(creep).spawns;
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (!spawn || spawn.spawning) continue;
        try {
            if (spawn.my) return spawn;
        } catch (e) { /* spawn gone */
        }
    }
    return null;
}

class RoleHubManager {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.creep.memory.other.stationary = true;
        this.creep.say(ICONS.haul, true);
        if (this.creep.store.getUsedCapacity() > 0) {
            this.deliverCargo();
            return;
        }
        // Renew spends the tick. A dry controller link has to be staged first:
        // link transfers run after creeps, and they can only forward what is
        // still sitting in the hub link.
        const hubLink = hubLive(this.creep).hubLink;
        const feedNow = this.shouldFeedControllerFromHub(hubLink) && this.controllerFeedStockOk();
        if (!feedNow && this.maybeRenew()) return;
        this.pickup();
    }

    maybeRenew() {
        const creep = this.creep;
        const ttl = creep.ticksToLive;
        if (!ttl || ttl >= CREEP_LIFE_TIME) {
            creep.memory.needsRenewal = undefined;
            return false;
        }

        const needsBigger = hubManagerNeedsBiggerBody(creep);
        if (needsBigger) {
            creep.memory.needsRenewal = undefined;
            if (ttl > HUB_RENEW_START) return false;
            const spawn = idleAdjacentSpawn(creep);
            if (spawn && spawn.recycleCreep(creep) === OK) return true;
            return false;
        }

        if (ttl > HUB_RENEW_TARGET) {
            creep.memory.needsRenewal = undefined;
            return false;
        }
        if (ttl > HUB_RENEW_START && !creep.memory.needsRenewal) return false;

        creep.memory.needsRenewal = true;
        const spawn = idleAdjacentSpawn(creep);
        if (!spawn) return false;

        const before = spawn.store[RESOURCE_ENERGY] || 0;
        switch (spawn.renewCreep(creep)) {
            case OK: {
                const cost = before - (spawn.store[RESOURCE_ENERGY] || 0);
                if (cost > 0 && global.bumpEnergyExpense) {
                    global.bumpEnergyExpense('renewal', creep.room.name, cost);
                }
                return true;
            }
            case ERR_NOT_ENOUGH_ENERGY:
                return false;
            default:
                creep.memory.needsRenewal = undefined;
                return false;
        }
    }

    spawnNeed() {
        if (this._spawnNeedTick === Game.time) return this._spawnNeed;
        const live = hubLive(this.creep);
        const need = [];
        const add = (s) => {
            if (!s || !s.store) return;
            if (s.store.getFreeCapacity(RESOURCE_ENERGY) > 0) need.push(s);
        };
        const spawns = live.spawns;
        for (let i = 0; i < spawns.length; i++) add(spawns[i]);
        const exts = live.exts;
        for (let i = 0; i < exts.length; i++) add(exts[i]);
        this._spawnNeedTick = Game.time;
        this._spawnNeed = need;
        return need;
    }

    surplusSink() {
        const powerSpawn = hubLive(this.creep).power;
        if (powerSpawn && roomCanProcessPower(this.room)
            && powerSpawn.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            return powerSpawn;
        }
        if (!roomCanFillNuker(this.room)) return null;
        const nuker = hubLive(this.creep).nuker;
        if (nuker) {
            const need = nuker.store.getFreeCapacity(RESOURCE_ENERGY);
            if (need > 0 && roomCanAffordNukerEnergy(this.room, need)) return nuker;
        }
        return null;
    }

    // Storage↔terminal is this creep's job. LabTech only runs the same
    // planners when no hub manager is alive. Ally staging is uncached so a
    // new request does not wait on the warehouse plan TTL.
    warehouseTask() {
        const cap = this.creep.store.getCapacity() || 0;
        // Evacuating: storage goes onto the terminal, nothing comes back.
        if (this.room.memory && this.room.memory.evacuate) {
            const evac = require('module.evacuate').planHubTask(this.room, cap);
            if (!evac) return null;
            if (!adjacentTo(this.creep, Game.getObjectById(evac.withdrawTarget))
                || !adjacentTo(this.creep, Game.getObjectById(evac.deliveryTarget))) return null;
            return evac;
        }
        const drain = RoleLabTech.planTerminalEnergyDrain(this.room, cap);
        if (drain
            && adjacentTo(this.creep, Game.getObjectById(drain.withdrawTarget))
            && adjacentTo(this.creep, Game.getObjectById(drain.deliveryTarget))) {
            return drain;
        }
        const ally = RoleLabTech.planAllyExportTask(this.room, cap);
        if (ally) {
            const aSrc = Game.getObjectById(ally.withdrawTarget);
            const aDest = Game.getObjectById(ally.deliveryTarget);
            if (adjacentTo(this.creep, aSrc) && adjacentTo(this.creep, aDest)) return ally;
        }
        const task = RoleLabTech.planWarehouseTask(this.room, cap);
        if (!task) return null;
        const src = Game.getObjectById(task.withdrawTarget);
        const dest = Game.getObjectById(task.deliveryTarget);
        if (!adjacentTo(this.creep, src) || !adjacentTo(this.creep, dest)) return null;
        return task;
    }

    liveWarehouseTask() {
        const task = this.creep.memory.warehouse;
        if (!task || !task.resource) return null;
        const src = Game.getObjectById(task.withdrawTarget);
        const dest = Game.getObjectById(task.deliveryTarget);
        if (!src || !dest) {
            this.creep.memory.warehouse = undefined;
            return null;
        }
        const carrying = (this.creep.store[task.resource] || 0) > 0;
        if (carrying ? !adjacentTo(this.creep, dest)
            : (!adjacentTo(this.creep, src) || !adjacentTo(this.creep, dest))) {
            this.creep.memory.warehouse = undefined;
            return null;
        }
        if (!(src.store[task.resource] > 0) && !(this.creep.store[task.resource] > 0)) {
            this.creep.memory.warehouse = undefined;
            return null;
        }
        if (!carrying && !task.swapReverse && dest.store.getFreeCapacity(task.resource) < 100) {
            this.creep.memory.warehouse = undefined;
            return null;
        }
        return task;
    }

    deliverCargo() {
        const task = this.liveWarehouseTask();
        if (task && (this.creep.store[task.resource] || 0) > 0) {
            const dest = Game.getObjectById(task.deliveryTarget);
            if (dest && adjacentTo(this.creep, dest) && dest.store.getFreeCapacity(task.resource) > 0) {
                const moved = Math.min(this.creep.store[task.resource] || 0, dest.store.getFreeCapacity(task.resource) || 0);
                if (this.creep.transfer(dest, task.resource) === OK) {
                    noteNukerEnergyDeposit(dest, task.resource, moved);
                    this.creep.memory.warehouse = task.swapReverse || undefined;
                }
                return;
            }
            this.creep.memory.warehouse = undefined;
        }

        if ((this.creep.store[RESOURCE_POWER] || 0) > 0) {
            const powerSpawn = hubLive(this.creep).power;
            if (powerSpawn && roomCanProcessPower(this.room)
                && powerSpawn.store.getFreeCapacity(RESOURCE_POWER) > 0) {
                this.creep.transfer(powerSpawn, RESOURCE_POWER);
                return;
            }
        }

        const mineral = Object.keys(this.creep.store).find(r => r !== RESOURCE_ENERGY && this.creep.store[r] > 0);
        if (mineral) {
            const storage = this.room.storage;
            const terminal = this.room.terminal;
            if (storage && adjacentTo(this.creep, storage) && storage.store.getFreeCapacity(mineral) > 0) {
                this.creep.transfer(storage, mineral);
                return;
            }
            if (terminal && adjacentTo(this.creep, terminal) && terminal.store.getFreeCapacity(mineral) > 0) {
                this.creep.transfer(terminal, mineral);
            }
            return;
        }

        this.deliverEnergy();
    }

    shouldFeedControllerFromHub(hubLink) {
        if (!hubLink) return false;
        if (this.spawnNeed().length) return false;
        const controllerLink = hubLive(this.creep).controllerLink;
        if (!controllerLink || !controllerLink.store) return false;
        const cEnergy = controllerLink.store[RESOURCE_ENERGY] || 0;
        const rcl = (this.room.controller && this.room.controller.level) || this.room.level || 0;
        // Maintenance is the downgrade drip. Surplus GCL spend stages until the
        // link is half full, then this creep goes back to spawn and warehouse.
        // Leaving the hub link empty used to starve the controller on a full
        // storage, because this creep runs before link transfers.
        if (rcl >= 8) return rcl8HubShouldStage(this.room, cEnergy);
        if ((this.room.energyState || 0) >= 2) {
            // Stockpile dump. Spare is often negative while we burn the pile;
            // that is the point. Keep the hub charged so the link can forward.
            return true;
        }
        // Below target: drip so the parked upgrader is not idle on an empty link.
        return cEnergy < 200;
    }

    // Harvest already in the hub may still drip. Do not pull warehouse energy
    // for upgrades once storage+terminal (above the terminal buffer) is at the floor.
    controllerFeedStockOk() {
        // Evacuating: only the downgrade guard still draws from the warehouse.
        if (this.room.memory && this.room.memory.evacuate) {
            const ctrl = this.room.controller;
            const max = typeof CONTROLLER_DOWNGRADE !== 'undefined' && ctrl ? CONTROLLER_DOWNGRADE[ctrl.level] : 0;
            return !!(max && typeof ctrl.ticksToDowngrade === 'number' && ctrl.ticksToDowngrade < max * 0.25);
        }
        const storage = this.room.storage;
        const terminal = this.room.terminal;
        const storageE = storage ? (storage.store[RESOURCE_ENERGY] || 0) : 0;
        const termE = terminal ? (terminal.store[RESOURCE_ENERGY] || 0) : 0;
        const buffer = typeof TERMINAL_ENERGY_BUFFER === 'number' ? TERMINAL_ENERGY_BUFFER : 0;
        const available = storageE + Math.max(0, termE - buffer);
        const floor = Math.max(CONTROLLER_FEED_FLOOR, this.room.energyCapacityAvailable || 0);
        if (available > floor) return true;
        if (!(available > 0)) return false;
        const controller = this.room.controller;
        if (!controller || controller.level < 8) return false;
        const ticks = controller.ticksToDowngrade;
        const max = typeof CONTROLLER_DOWNGRADE !== 'undefined' ? CONTROLLER_DOWNGRADE[8] : 0;
        return !!(max && typeof ticks === 'number' && ticks < max * 0.25);
    }

    adjacentLowTower() {
        const floor = towerFillFloor(this.room);
        const towers = hubLive(this.creep).towers;
        for (let i = 0; i < towers.length; i++) {
            const tower = towers[i];
            if (!tower || !tower.store) continue;
            if ((tower.store[RESOURCE_ENERGY] || 0) >= floor) continue;
            if (tower.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) continue;
            return tower;
        }
        return null;
    }

    deliverEnergy() {
        const spawnNeed = this.spawnNeed();
        if (spawnNeed.length) {
            this.creep.transfer(spawnNeed[0], RESOURCE_ENERGY);
            return;
        }

        const tower = this.adjacentLowTower();
        if (tower) {
            this.creep.transfer(tower, RESOURCE_ENERGY);
            return;
        }

        const hubLink = hubLive(this.creep).hubLink;
        if (this.shouldFeedControllerFromHub(hubLink) && this.controllerFeedStockOk()
            && adjacentTo(this.creep, hubLink)
            && hubLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            this.creep.transfer(hubLink, RESOURCE_ENERGY);
            return;
        }

        const sink = this.surplusSink();
        if (sink) {
            const moved = Math.min(this.creep.store[RESOURCE_ENERGY] || 0, sink.store.getFreeCapacity(RESOURCE_ENERGY) || 0);
            if (this.creep.transfer(sink, RESOURCE_ENERGY) === OK) {
                noteNukerEnergyDeposit(sink, RESOURCE_ENERGY, moved);
            }
            return;
        }

        // Storage is the bulk warehouse. Terminal topping is a planned
        // warehouse withdraw from storage, not a default dump of hub energy.
        const storage = this.room.storage;
        const terminal = this.room.terminal;
        if (storage && adjacentTo(this.creep, storage) && storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            this.creep.transfer(storage, RESOURCE_ENERGY);
            return;
        }
        if (terminal && adjacentTo(this.creep, terminal) && terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            this.creep.transfer(terminal, RESOURCE_ENERGY);
        }
    }

    pickup() {
        const hubLink = hubLive(this.creep).hubLink;
        const feedController = this.shouldFeedControllerFromHub(hubLink);
        // Keep hub stocked while it is the controller pump (RCL<8 dump or
        // RCL8 maintenance). Drain it only when spawn needs energy or that
        // pump is off.
        if (hubLink && adjacentTo(this.creep, hubLink)
            && (hubLink.store[RESOURCE_ENERGY] || 0) > 0 && !feedController) {
            const task = this.creep.memory.warehouse;
            if (task && task.resource === RESOURCE_ENERGY) this.creep.memory.warehouse = undefined;
            this.creep.withdraw(hubLink, RESOURCE_ENERGY);
            return;
        }

        const storage = this.room.storage;
        const terminal = this.room.terminal;
        const storageE = storage ? (storage.store[RESOURCE_ENERGY] || 0) : 0;
        const termE = terminal ? (terminal.store[RESOURCE_ENERGY] || 0) : 0;
        // Spawn and tower fills may spend terminal energy down to the fee
        // reserve. Controller drip and surplus sinks keep the send buffer.
        const pullEnergy = (forBank) => {
            if (storageE > 0 && adjacentTo(this.creep, storage)) {
                this.creep.withdraw(storage, RESOURCE_ENERGY);
                return true;
            }
            const floor = forBank
                ? terminalEnergyFloor(this.room)
                : (typeof TERMINAL_ENERGY_BUFFER === 'number' ? TERMINAL_ENERGY_BUFFER : 0);
            const free = this.creep.store.getFreeCapacity(RESOURCE_ENERGY);
            const amount = Math.min(free, termE - floor);
            if (terminal && amount > 0 && adjacentTo(this.creep, terminal)) {
                this.creep.withdraw(terminal, RESOURCE_ENERGY, amount);
                return true;
            }
            return false;
        };

        const powerSpawn = hubLive(this.creep).power;
        if (powerSpawn && roomCanProcessPower(this.room)
            && powerSpawn.store.getFreeCapacity(RESOURCE_POWER) > 0) {
            if (storage && (storage.store[RESOURCE_POWER] || 0) > 0 && adjacentTo(this.creep, storage)) {
                this.creep.withdraw(storage, RESOURCE_POWER);
                return;
            }
            if (terminal && (terminal.store[RESOURCE_POWER] || 0) > 0 && adjacentTo(this.creep, terminal)) {
                this.creep.withdraw(terminal, RESOURCE_POWER);
                return;
            }
        }

        if (this.spawnNeed().length && pullEnergy(true)) return;
        if (this.adjacentLowTower() && pullEnergy(true)) return;
        if (feedController && this.controllerFeedStockOk()
            && hubLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0 && pullEnergy(false)) return;

        let task = this.liveWarehouseTask();
        if (!task) {
            task = this.warehouseTask();
            if (task) this.creep.memory.warehouse = task;
        }
        if (task) {
            const src = Game.getObjectById(task.withdrawTarget);
            if (src && adjacentTo(this.creep, src) && src.store[task.resource] > 0) {
                const amount = Math.min(
                    task.amount || this.creep.store.getFreeCapacity(),
                    src.store[task.resource],
                    this.creep.store.getFreeCapacity()
                );
                if (amount > 0) this.creep.withdraw(src, task.resource, amount);
                return;
            }
            this.creep.memory.warehouse = undefined;
        }

        if (this.surplusSink() && pullEnergy(false)) return;
        this.creep.idleFor(8);
    }
}

profiler.registerClass(RoleHubManager, 'HubManager');
module.exports = RoleHubManager;
module.exports.hubLive = hubLive;
