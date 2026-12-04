/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Per-room low-power mode, in the spirit of Overmind's adult energetics.
 *
 * A room enters when storage and the terminal are both near their total
 * capacity. It leaves only after one of them has opened by a wider margin,
 * so one terminal send cannot flap the flag. While the flag is set, remote
 * miners and haulers stop walking energy home, and the room stops replacing
 * that fleet and its local shuttles.
 *
 * Defense, the safe-mode charge, breach and nuke loading, labs, power, and
 * the funnel are not this flag. Those creeps keep their jobs, and a room
 * below the energy target, under RCL 8, marked as the funnel, or marked as
 * the GCL sink never enters. The sink is a below-RCL8 funnel room, so both
 * gates already refuse it; the sink flag is checked too so a refresh cannot
 * put the flag back after the sink clears it. Decision helpers stay free of Game.
 */

'use strict';

// Overmind: storage used > STORAGE_CAPACITY - 100k, terminal used > TERMINAL_CAPACITY - 50k.
const ENTER_STORAGE_FREE = 100000;
const ENTER_TERMINAL_FREE = 50000;
// A pressure send is 25k and an energy send is 10k. The exit line sits
// another send-width past the enter line so the room cannot bounce.
const EXIT_STORAGE_FREE = 200000;
const EXIT_TERMINAL_FREE = 100000;
const PARK_TICKS = 15;

const PARK_ROLE = {remoteHarvester: 1, remoteHauler: 1};

function tight(free, limit) {
    return typeof free === 'number' && free < limit;
}

function blocked(view) {
    if (!view) return true;
    if (!((view.level || 0) >= 8)) return true;
    if (view.funnel) return true;
    if (view.gclSink) return true;
    if (view.storageFree == null || view.terminalFree == null) return true;
    // Below the operating target the room still needs income for towers,
    // labs, and the power spawn. Full of minerals is not full of energy.
    if (!((view.energyState || 0) >= 2)) return true;
    return false;
}

/**
 * @param {boolean} active room.memory.lowPower from the previous decision
 * @param {{level:number, funnel?:boolean, gclSink?:boolean, energyState:number, storageFree:?number, terminalFree:?number}} view
 */
function wantsLowPower(active, view) {
    if (blocked(view)) return false;
    const storageLine = active ? EXIT_STORAGE_FREE : ENTER_STORAGE_FREE;
    const terminalLine = active ? EXIT_TERMINAL_FREE : ENTER_TERMINAL_FREE;
    return tight(view.storageFree, storageLine) && tight(view.terminalFree, terminalLine);
}

/**
 * Remote miners and haulers. A creep on an exit, in a source-keeper room,
 * under threat, or holding a safe-mode / breach / nuke job is not parked.
 *
 * Two reasons park a creep and they differ on cargo:
 *  - lowPower (storage and terminal full): energy carried outside the colony
 *    is dropped, nothing is worth walking home.
 *  - netPark (the remote was parked by the budget: net or energy-per-CPU floor):
 *    this only stops NEW work. A hauler that already holds cargo keeps running
 *    so it walks the load home and delivers it. It never drops cargo: storage
 *    has room, and a parked hauler used to sit in the colony holding a full
 *    load for the whole park window. Once empty it is recycled: a parked
 *    remote stays out for a full probe window, so an idle body only ages out
 *    and the probe restaffs from fresh spawns.
 */
function parkDecision(view) {
    const no = {park: false, drop: false};
    if (!view || (!view.lowPower && !view.netPark)) return no;
    if (!PARK_ROLE[view.role]) return no;
    if (view.job || view.fleeNuke || view.operation || view.military || view.recycling) return no;
    if (view.sk || view.threat || view.onExit) return no;
    if (!view.lowPower) {
        const cargo = view.cargo != null ? view.cargo : (view.energy || 0);
        if (view.role === 'remoteHauler' && cargo > 0) return no;
        // A hauler reaches here empty. A miner may still hold a trickle; recycle
        // hands that to storage.
        return {park: true, drop: false, recycle: true};
    }
    const drop = !!(view.outside && (view.energy || 0) > 0);
    return {park: true, drop};
}

/**
 * Local hauler or shuttle. Towers, a hungry spawn, a non-energy haul, and
 * the safe-mode / breach job still run. Otherwise the creep idles instead
 * of compacting energy into a full store.
 */
function workerShouldIdle(view) {
    if (!view || !view.lowPower) return false;
    if (view.job || view.towerLow || view.spawnHungry || view.carriedOther) return false;
    return true;
}

function energyKey() {
    return typeof RESOURCE_ENERGY === 'string' ? RESOURCE_ENERGY : 'energy';
}

function energyAmount(store) {
    if (!store) return 0;
    return store[energyKey()] || 0;
}

function isOn(room) {
    if (!room) return false;
    if (room._lowPowerTick === Game.time) return !!room._lowPower;
    return !!(room.memory && room.memory.lowPower);
}

function roomView(room) {
    const storage = room.storage;
    const terminal = room.terminal;
    const controller = room.controller;
    return {
        level: (controller && controller.level) || room.level || 0,
        funnel: !!(typeof Memory !== 'undefined' && Memory._funnelRoom === room.name),
        gclSink: !!((room.memory && room.memory.gclSink) || (typeof Memory !== 'undefined' && Memory._gclSink === room.name)),
        energyState: room.energyState || 0,
        storageFree: storage && storage.store ? storage.store.getFreeCapacity() : null,
        terminalFree: terminal && terminal.store ? terminal.store.getFreeCapacity() : null,
    };
}

function refresh(room) {
    if (!room) return false;
    const mem = room.memory || (room.memory = {});
    const on = wantsLowPower(!!mem.lowPower, roomView(room));
    if (on) mem.lowPower = 1;
    else if (mem.lowPower) delete mem.lowPower;
    room._lowPower = on ? 1 : 0;
    room._lowPowerTick = Game.time;
    return on;
}

function parkCreep(creep) {
    if (!creep || !creep.memory || typeof Game === 'undefined') return false;
    const mem = creep.memory;
    const colony = mem.colony ? Game.rooms[mem.colony] : null;
    const remote = (mem.other && mem.other.remoteRoom) || mem.destination;
    let netPark = false;
    try {
        const budget = require('remoteBudget');
        netPark = !!(remote && budget.netHeld(remote));
    } catch (e) { /* budget module optional */
    }
    const lowPowerOn = isOn(colony);
    if (!lowPowerOn && !netPark) return false;
    const here = creep.room;
    const pos = creep.pos;
    const intel = here && typeof INTEL !== 'undefined' ? INTEL[here.name] : null;
    const decision = parkDecision({
        lowPower: lowPowerOn,
        netPark: netPark,
        role: mem.role,
        job: !!(mem.safeModeJob || mem.breachLoad),
        fleeNuke: !!(mem.fleeNukeTime && Game.time < mem.fleeNukeTime),
        operation: !!mem.operation,
        military: !!mem.military,
        recycling: !!mem.recycling,
        sk: !!((here && here.memory && here.memory.sk) || (intel && intel.sk)),
        threat: !!(intel && intel.threatLevel),
        onExit: !!(pos && (pos.x === 0 || pos.y === 0 || pos.x === 49 || pos.y === 49)),
        energy: energyAmount(creep.store),
        cargo: creep.store && creep.store.getUsedCapacity ? creep.store.getUsedCapacity() : energyAmount(creep.store),
        outside: !!(here && colony && here.name !== colony.name),
    });
    if (!decision.park) return false;
    // Net-parked and empty: recycle for the refund instead of idling out the window.
    if (decision.recycle && creep.recycleCreep && !(here && here.hostileCreeps && here.hostileCreeps.length)) {
        // Read by monitoring/invariants.js noteDeath to skip the dw counter for this death.
        mem._parkRecycle = Game.time;
        creep.recycleCreep();
        return true;
    }
    const heap = global.creepHeap && global.creepHeap(creep.name);
    // Already parked. The idle skip and the idle getter still see hostiles,
    // exits, and the recheck tick. Refreshing here would clear idleSet.
    if (heap && heap.idle > Game.time) return false;
    if (here && here.hostileCreeps && here.hostileCreeps.length) return false;
    if (decision.drop && creep.drop) creep.drop(energyKey());
    if (creep.idleFor) creep.idleFor(PARK_TICKS);
    return true;
}

module.exports = {
    ENTER_STORAGE_FREE,
    ENTER_TERMINAL_FREE,
    EXIT_STORAGE_FREE,
    EXIT_TERMINAL_FREE,
    PARK_TICKS,
    wantsLowPower,
    parkDecision,
    workerShouldIdle,
    refresh,
    isOn,
    parkCreep,
};
