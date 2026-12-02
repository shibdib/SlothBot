/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Keep two safe-mode charges stocked.
 *
 * generateSafeMode has to be a creep, standing on the controller, holding
 * 1000 ghodium. The remote-hauler attempt sets a flag and acts for one
 * tick, so a creep that is not already adjacent withdraws or steps once
 * and never finishes. This job stays on the creep until the charge exists
 * or the ghodium is gone.
 *
 * A room that is already evacuating does not spend a hauler on this.
 * Decision helpers stay free of Game.
 */

'use strict';

const STOCK_TARGET = 2;
const STOCK_COST_FALLBACK = 1000;
const STOCK_ROLES = {hauler: 1, remoteHauler: 1, miscHauler: 1, drone: 1, fuelTruck: 1};

function stockCost() {
    return typeof SAFE_MODE_COST === 'number' ? SAFE_MODE_COST : STOCK_COST_FALLBACK;
}

function ghodiumKey() {
    return typeof RESOURCE_GHODIUM === 'string' ? RESOURCE_GHODIUM : 'G';
}

function needsStock(state) {
    if (!state || !state.my) return false;
    if ((state.level || 0) < 6) return false;
    const target = state.target == null ? STOCK_TARGET : state.target;
    if ((state.charges || 0) >= target) return false;
    const cost = state.cost == null ? stockCost() : state.cost;
    return (state.ghodium || 0) >= cost;
}

function pickStockCreep(creeps, cost) {
    const need = cost || stockCost();
    let best = null;
    let bestScore = -1;
    if (!creeps) return null;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (!creep || !creep.inRoom || creep.spawning || creep.recycling || creep.job) continue;
        if (creep.fleeing || creep.ttl < 400) continue;
        if (!STOCK_ROLES[creep.role]) continue;
        if (!(creep.capacity >= need)) continue;
        const holding = (creep.ghodium || 0) >= need;
        if (!holding && !((creep.free || 0) >= need)) continue;
        let score = holding ? 100 : 0;
        if (creep.role === 'hauler' || creep.role === 'miscHauler') score += 30;
        else if (creep.role === 'drone') score += 20;
        else score += 10;
        score += Math.min(creep.free || 0, need) / need;
        if (score > bestScore) {
            bestScore = score;
            best = creep.name;
        }
    }
    return best;
}

function nextStockAction(view) {
    if (!view) return 'abort';
    const target = view.target == null ? STOCK_TARGET : view.target;
    const cost = view.cost || stockCost();
    if ((view.charges || 0) >= target) return 'done';
    if (!view.inColony) return 'moveHome';
    if ((view.ghodium || 0) >= cost) return view.nearController ? 'generate' : 'moveController';
    const other = (view.carried || 0) - (view.ghodium || 0);
    const deficit = cost - (view.ghodium || 0);
    if ((view.free || 0) < deficit && other > 0) return view.nearStore ? 'dump' : 'moveStore';
    // Partial ghodium and no room to finish it. Drop the job instead of stalling.
    if ((view.free || 0) < deficit) return 'abort';
    const supply = view.storeSupply != null ? view.storeSupply : (view.storeHas ? deficit : 0);
    if (supply < deficit) return 'abort';
    return view.nearStore ? 'withdraw' : 'moveStore';
}

function ghodiumHave(room) {
    const key = ghodiumKey();
    const storage = (room.storage && room.storage.store && room.storage.store[key]) || 0;
    const terminal = (room.terminal && room.terminal.store && room.terminal.store[key]) || 0;
    return storage + terminal;
}

function pickGhodiumStore(storageAmt, terminalAmt, remaining) {
    const s = storageAmt || 0;
    const t = terminalAmt || 0;
    const need = remaining > 0 ? remaining : 0;
    if (s > 0 && s >= need) return 'storage';
    if (t > 0 && t >= need) return 'terminal';
    if (s > 0 || t > 0) return s >= t ? 'storage' : 'terminal';
    return null;
}

function ghodiumPile(room, remaining) {
    const key = ghodiumKey();
    const storage = room.storage;
    const terminal = room.terminal;
    const pick = pickGhodiumStore(
        storage && storage.store ? storage.store[key] : 0,
        terminal && terminal.store ? terminal.store[key] : 0,
        remaining);
    if (pick === 'storage') return storage;
    if (pick === 'terminal') return terminal;
    return storage || terminal || null;
}

function carryCapacity(creep) {
    if (creep.store && creep.store.getCapacity) {
        const amount = creep.store.getCapacity();
        if (amount > 0) return amount;
    }
    return creep.carryCapacity || 0;
}

function carryFree(creep) {
    if (creep.store && creep.store.getFreeCapacity) return creep.store.getFreeCapacity() || 0;
    return 0;
}

function carriedAmount(creep) {
    const store = creep.store;
    if (!store) return 0;
    if (store.getUsedCapacity) return store.getUsedCapacity() || 0;
    return 0;
}

function summarize(creep, roomName) {
    const key = ghodiumKey();
    return {
        name: creep.name,
        role: creep.memory && creep.memory.role,
        spawning: !!creep.spawning,
        ttl: creep.ticksToLive || 0,
        inRoom: !!(creep.room && creep.room.name === roomName),
        recycling: !!(creep.memory && creep.memory.recycling),
        fleeing: !!(creep.memory && creep.memory.fleeNukeTime && Game.time < creep.memory.fleeNukeTime),
        job: !!(creep.memory && (creep.memory.safeModeJob || creep.memory.breachLoad)),
        capacity: carryCapacity(creep),
        free: carryFree(creep),
        ghodium: (creep.store && creep.store[key]) || 0,
    };
}

function clearJob(creep, room) {
    if (creep.memory) delete creep.memory.safeModeJob;
    if (room && room.memory && room.memory._smCreep === creep.name) delete room.memory._smCreep;
}

function homeRoom(creep) {
    const name = creep.memory && creep.memory.colony;
    if (name && typeof Game !== 'undefined' && Game.rooms && Game.rooms[name]) return Game.rooms[name];
    return creep.room;
}

function largestOther(store, skip) {
    let best = null;
    let bestAmt = 0;
    if (!store) return null;
    for (const key in store) {
        if (key === skip) continue;
        const amount = store[key];
        if (typeof amount === 'number' && amount > bestAmt) {
            bestAmt = amount;
            best = key;
        }
    }
    return best;
}

function consider(room, creeps) {
    if (!room || !room.controller || !room.controller.my || !room.memory) return;
    if (room.memory.breachEvac || room.memory.evacuate) return;
    const nukeEta = room.memory.nuke;
    if (typeof nukeEta === 'number' && nukeEta <= 200) return;
    const cost = stockCost();
    const level = room.controller.level || room.level || 0;
    if (!needsStock({
        my: true,
        level,
        charges: room.controller.safeModeAvailable || 0,
        ghodium: ghodiumHave(room),
        target: STOCK_TARGET,
        cost,
    })) {
        return;
    }
    const stamped = room.memory._smCreep;
    if (stamped && Game.creeps && Game.creeps[stamped] && Game.creeps[stamped].memory.safeModeJob) return;
    const summaries = [];
    const list = creeps || [];
    for (let i = 0; i < list.length; i++) {
        if (list[i]) summaries.push(summarize(list[i], room.name));
    }
    const name = pickStockCreep(summaries, cost);
    if (!name || !Game.creeps || !Game.creeps[name]) return;
    const creep = Game.creeps[name];
    creep.memory.safeModeJob = 1;
    // The one-tick hauler attempt bails out when this flag is set.
    creep.memory.safemodeCheck = true;
    room.memory._smCreep = name;
}

function drive(creep) {
    if (!creep || !creep.memory || !creep.memory.safeModeJob) return false;
    if (creep.memory.fleeNukeTime && typeof Game !== 'undefined' && Game.time < creep.memory.fleeNukeTime) {
        clearJob(creep, homeRoom(creep));
        return false;
    }
    const home = homeRoom(creep);
    if (!home || !home.controller || !home.controller.my) {
        clearJob(creep, home);
        return false;
    }
    if (home.memory && (home.memory.breachEvac || home.memory.evacuate)) {
        clearJob(creep, home);
        return false;
    }
    const cost = stockCost();
    const key = ghodiumKey();
    const ghodium = (creep.store && creep.store[key]) || 0;
    const deficit = Math.max(0, cost - ghodium);
    const pile = ghodiumPile(home, deficit);
    const inColony = !!(creep.room && creep.room.name === home.name);
    const action = nextStockAction({
        charges: home.controller.safeModeAvailable || 0,
        target: STOCK_TARGET,
        cost,
        inColony,
        ghodium,
        carried: carriedAmount(creep),
        free: carryFree(creep),
        nearController: !!(inColony && creep.pos && creep.pos.isNearTo(home.controller)),
        nearStore: !!(pile && creep.pos && creep.pos.isNearTo(pile)),
        storeHas: !!(pile && pile.store && (pile.store[key] || 0) > 0),
        storeSupply: ghodiumHave(home),
    });
    if (action === 'done' || action === 'abort') {
        clearJob(creep, home);
        return false;
    }
    if (action === 'moveHome') {
        const anchor = home.storage || home.terminal || home.controller;
        if (anchor && creep.shibMove) creep.shibMove(anchor);
        return true;
    }
    if (action === 'moveController') {
        if (creep.shibMove) creep.shibMove(home.controller);
        return true;
    }
    if (action === 'moveStore') {
        if (pile && creep.shibMove) creep.shibMove(pile);
        return true;
    }
    if (action === 'dump') {
        const resource = largestOther(creep.store, key);
        const dest = pile || home.storage || home.terminal;
        if (resource && dest) creep.transfer(dest, resource);
        return true;
    }
    if (action === 'withdraw' && pile) {
        const free = carryFree(creep);
        const pileG = (pile.store && pile.store[key]) || 0;
        const amount = Math.min(deficit, free || deficit, pileG);
        creep.withdraw(pile, key, amount);
        return true;
    }
    if (action === 'generate') {
        if (typeof creep.generateSafeMode !== 'function') {
            clearJob(creep, home);
            return false;
        }
        const result = creep.generateSafeMode(home.controller);
        if (result === OK) {
            clearJob(creep, home);
            return false;
        }
        // Still walking or the controller was busy this tick. Keep the job.
        if (result === ERR_NOT_IN_RANGE || result === ERR_BUSY) return true;
        clearJob(creep, home);
        return false;
    }
    clearJob(creep, home);
    return false;
}

module.exports = {
    STOCK_TARGET,
    needsStock,
    pickStockCreep,
    pickGhodiumStore,
    nextStockAction,
    consider,
    drive,
};
