/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Parent-room hauler for a room that has no terminal yet. Fills at the
 * parent's storage and drops into the child's storage, containers, or a
 * worker. Stops when Memory._preTerm drops the haul, so the parent is not
 * drained after the terminal (or energy recovery) takes over.
 */

const profiler = require('tools.profiler');
const preTerminal = require('module.preTerminal');

const WORKERS = preTerminal.WORKER_ROLES;

function energyKey() {
    return typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
}

function moveToRoom(creep, roomName) {
    if (!roomName || creep.room.name === roomName) return false;
    if (typeof RoomPosition !== 'function' || !creep.shibMove) return false;
    creep.shibMove(new RoomPosition(25, 25, roomName), {range: 22});
    return true;
}

function give(creep, target) {
    const result = creep.transfer(target, energyKey());
    if (result === ERR_NOT_IN_RANGE && creep.shibMove) creep.shibMove(target);
    return true;
}

function freeStore(store) {
    if (!store || !store.getFreeCapacity) return 0;
    const free = store.getFreeCapacity(energyKey());
    return free > 0 ? free : 0;
}

function pickContainer(room) {
    const containers = room.containers || [];
    const anchor = (room.controller && room.controller.pos) || null;
    let best = null;
    let bestFree = 0;
    let bestRange = Infinity;
    for (let i = 0; i < containers.length; i++) {
        const box = containers[i];
        const free = box && box.store ? freeStore(box.store) : 0;
        if (!(free > 0)) continue;
        const range = (anchor && box.pos && anchor.getRangeTo) ? anchor.getRangeTo(box.pos) : 0;
        if (free > bestFree || (free === bestFree && range < bestRange)) {
            best = box;
            bestFree = free;
            bestRange = range;
        }
    }
    return best;
}

function pickWorker(room, self) {
    const creeps = room.myCreeps || [];
    let best = null;
    let bestFree = 0;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (!creep || creep === self || creep.spawning) continue;
        const role = creep.memory && creep.memory.role;
        if (!WORKERS[role]) continue;
        const free = creep.store && creep.store.getFreeCapacity
            ? creep.store.getFreeCapacity(energyKey())
            : 0;
        if (free > bestFree) {
            best = creep;
            bestFree = free;
        }
    }
    return best;
}

function near(creep, target, range) {
    if (!creep.pos || !target) return false;
    if (creep.pos.inRangeTo) return creep.pos.inRangeTo(target, range);
    if (creep.pos.getRangeTo) return creep.pos.getRangeTo(target) <= range;
    return false;
}

class RolePreHauler {
    constructor(creep) {
        this.creep = creep;
        this.performRoleActions();
    }

    performRoleActions() {
        const creep = this.creep;
        if (creep.tryToBoost && creep.tryToBoost()) return;
        if (creep.memory.recycling) {
            if (creep.recycleCreep) creep.recycleCreep();
            return;
        }
        const carried = (creep.store && creep.store.getUsedCapacity)
            ? creep.store.getUsedCapacity(energyKey())
            : 0;
        if (carried > 0) this.deliver();
        else if (preTerminal.preTermActive(creep.memory, 'haul')) this.fill();
        else if (creep.idleFor) creep.idleFor(10);
    }

    fill() {
        const creep = this.creep;
        const home = creep.memory.colony;
        if (moveToRoom(creep, home)) return;
        const budget = preTerminal.withdrawBudget(creep.room);
        if (!(budget > 0)) {
            if (creep.idleFor) creep.idleFor(10);
            return;
        }
        const bank = this.pickBank();
        if (!bank) {
            if (creep.idleFor) creep.idleFor(10);
            return;
        }
        const have = bank.store[energyKey()] || 0;
        const free = creep.store.getFreeCapacity ? creep.store.getFreeCapacity(energyKey()) : 0;
        const amount = Math.min(have, free, budget);
        if (!(amount > 0)) {
            if (creep.idleFor) creep.idleFor(10);
            return;
        }
        const result = creep.withdraw(bank, energyKey(), amount);
        if (result === ERR_NOT_IN_RANGE && creep.shibMove) creep.shibMove(bank);
    }

    pickBank() {
        const room = this.creep.room;
        const key = energyKey();
        const piles = [];
        if (room.storage && room.storage.store) piles.push(room.storage);
        if (room.terminal && room.terminal.store) piles.push(room.terminal);
        let best = null;
        let bestAmt = 0;
        for (let i = 0; i < piles.length; i++) {
            const amt = piles[i].store[key] || 0;
            if (amt > bestAmt) {
                best = piles[i];
                bestAmt = amt;
            }
        }
        return best;
    }

    deliver() {
        const creep = this.creep;
        const dest = creep.memory.destination;
        if (moveToRoom(creep, dest)) return;
        const room = creep.room;
        if (room.storage && freeStore(room.storage.store) > 0) {
            give(creep, room.storage);
            return;
        }
        const box = pickContainer(room);
        if (box) {
            give(creep, box);
            return;
        }
        const worker = pickWorker(room, creep);
        if (worker) {
            give(creep, worker);
            return;
        }
        const spawns = room.spawns;
        const anchor = (spawns && spawns.length && spawns[0]) || room.controller;
        if (anchor && !near(creep, anchor, 2)) {
            if (creep.shibMove) creep.shibMove(anchor, {range: 2});
            return;
        }
        if (creep.drop) creep.drop(energyKey());
    }
}

profiler.registerClass(RolePreHauler, 'PreHauler');
module.exports = RolePreHauler;
