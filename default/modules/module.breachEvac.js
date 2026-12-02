/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Ship a room's terminal stock to a safe owned room when the room itself
 * is about to lose it.
 *
 * A player already standing on a damaged spawn, storage, or terminal with
 * no safe-mode charge left will destroy the pile in place. A nuke the
 * rampart cannot absorb does the same, and an active safe mode does not
 * stop a nuke. Ordinary balancing refuses to send out of a room marked
 * dangerousAttack, which is the right default while the room can still
 * be held. This path runs only after that is no longer true.
 *
 * The hub manager keeps moving storage onto the terminal. When no hub
 * manager is alive, one carry creep does that load. Decision helpers
 * below stay free of Game so the harness can run them.
 */

'use strict';

const ENERGY_KEEP = 10000;
const FEE_RESERVE = 2000;
const RESOURCE_MAX = 5000;
const ENERGY_MAX = 10000;
const RESOURCE_MIN = 100;
const ENERGY_MIN = 1000;
const EVAC_TIMEOUT = 10000;
const CONTACT_TAIL = 150;
const BREACH_RANGE = 2;
const NUKE_RANGE = 2;
const NUKE_ETA = 1500;
const NUKE_IMPACT = 10000000;
const NUKE_SPLASH = 5000000;
const LOAD_ROLES = {hauler: 1, remoteHauler: 1, miscHauler: 1, drone: 1, fuelTruck: 1};

function energyKey() {
    return typeof RESOURCE_ENERGY === 'string' ? RESOURCE_ENERGY : 'energy';
}

function nukeIncoming(range) {
    if (typeof range !== 'number' || range < 0 || range > NUKE_RANGE) return 0;
    return range === 0 ? NUKE_IMPACT : NUKE_SPLASH;
}

function stackedIncoming(ranges) {
    let total = 0;
    if (!ranges) return 0;
    for (let i = 0; i < ranges.length; i++) total += nukeIncoming(ranges[i]);
    return total;
}

// A rampart on the tile is what the nuke hits. Structure hits matter only
// when the tile has no rampart.
function armorFails(rampartHits, structureHits, incoming) {
    if (!(incoming > 0)) return false;
    const armor = rampartHits > 0 ? rampartHits : (structureHits || 0);
    return armor < incoming;
}

function terminalEnergySendable(terminalEnergy, storageEnergy, keep, feeReserve) {
    const roomEnergy = (terminalEnergy || 0) + (storageEnergy || 0);
    const spare = Math.max(0, roomEnergy - (keep || 0));
    const terminalSpare = Math.max(0, (terminalEnergy || 0) - (feeReserve || 0));
    return Math.min(spare, terminalSpare);
}

function eachAmount(store, fn) {
    if (!store) return;
    for (const key in store) {
        const amount = store[key];
        if (typeof amount === 'number' && amount > 0) fn(key, amount);
    }
}

function pickCargo(store, storageEnergy, keep, feeReserve, resourceMax, energyMax) {
    const energy = energyKey();
    let best = null;
    let bestAmt = 0;
    eachAmount(store, (key, amount) => {
        if (key === energy) return;
        if (amount > bestAmt) {
            bestAmt = amount;
            best = key;
        }
    });
    const resMax = resourceMax || RESOURCE_MAX;
    if (best && bestAmt >= RESOURCE_MIN) {
        return {resource: best, amount: Math.min(bestAmt, resMax)};
    }
    const terminalEnergy = (store && store[energy]) || 0;
    const send = Math.min(
        terminalEnergySendable(terminalEnergy, storageEnergy, keep == null ? ENERGY_KEEP : keep, feeReserve == null ? FEE_RESERVE : feeReserve),
        energyMax || ENERGY_MAX
    );
    if (send >= ENERGY_MIN) return {resource: energy, amount: send};
    return null;
}

function pickStorageCargo(storageStore, terminalStore, terminalFree, keep, feeReserve) {
    if (!(terminalFree > 0)) return null;
    const energy = energyKey();
    const reserve = feeReserve == null ? FEE_RESERVE : feeReserve;
    const terminalEnergy = (terminalStore && terminalStore[energy]) || 0;
    // Fee energy to the reserve. Done before minerals so a mineral pile cannot
    // fill the terminal and leave the evac unable to pay its fees.
    const feeCargo = () => {
        if (terminalEnergy >= reserve) return null;
        const storageEnergy = (storageStore && storageStore[energy]) || 0;
        const spare = Math.max(0, storageEnergy + terminalEnergy - (keep == null ? ENERGY_KEEP : keep));
        const amount = Math.min(spare, reserve - terminalEnergy, terminalFree, storageEnergy);
        if (amount >= RESOURCE_MIN) return {resource: energy, amount: Math.floor(amount)};
        return null;
    };
    if (terminalEnergy < reserve) {
        const fee = feeCargo();
        if (fee) return fee;
    }
    let best = null;
    let bestAmt = 0;
    eachAmount(storageStore, (key, amount) => {
        if (key === energy) return;
        if (amount > bestAmt) {
            bestAmt = amount;
            best = key;
        }
    });
    if (best && bestAmt >= RESOURCE_MIN) {
        return {resource: best, amount: Math.min(bestAmt, terminalFree, RESOURCE_MAX)};
    }
    return feeCargo();
}

function minSend(resource) {
    return resource === energyKey() ? ENERGY_MIN : RESOURCE_MIN;
}

// Shrink the shipment until the terminal can pay the fee (and the energy
// payload, when the payload is energy). feeFor(amount) is the energy cost.
function clampToFee(amount, resource, energy, feeFor) {
    const floor = minSend(resource);
    let n = Math.floor(amount || 0);
    const have = energy || 0;
    if (n < floor || have <= 0 || typeof feeFor !== 'function') return 0;
    while (n >= floor) {
        const fee = feeFor(n) || 0;
        const need = (resource === energyKey() ? n : 0) + fee;
        if (need <= have) return n;
        const next = Math.floor(n * 0.75);
        if (next === n) return 0;
        n = next;
    }
    return 0;
}

function pickDest(candidates) {
    let best = null;
    if (!candidates) return null;
    for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        if (!cand || cand.self || cand.dangerous || cand.breaching) continue;
        if (!(cand.free > 0)) continue;
        if (!best) {
            best = cand;
            continue;
        }
        const core = cand.role === 'core';
        const bestCore = best.role === 'core';
        if (core !== bestCore) {
            if (core) best = cand;
            continue;
        }
        if (cand.dist < best.dist || (cand.dist === best.dist && cand.free > best.free)) best = cand;
    }
    return best ? best.name : null;
}

function updateEvac(started, view, time) {
    let active = started || 0;
    let ended = false;
    let began = false;
    if (active) {
        const age = time - active;
        if (shouldClear({
            nukeThreat: view && view.nukeThreat,
            safeMode: view && view.safeMode,
            expired: age > EVAC_TIMEOUT,
            criticalHurt: view && view.criticalHurt,
            structuresHurt: view && view.structuresHurt,
            age,
        })) {
            active = 0;
            ended = true;
        }
    }
    if (!active && wanted(view)) {
        active = time;
        began = true;
    }
    return {active, ended, began};
}

function wanted(state) {
    if (!state || !state.hasTerminal) return false;
    if (state.nukeThreat) return true;
    if (state.safeMode) return false;
    if (state.charges > 0) return false;
    return !!state.criticalHurt;
}

function shouldClear(state) {
    if (!state) return true;
    // Safe mode stops creeps. It does not stop a nuke, so a nuke the armor
    // cannot take keeps the terminal sending.
    if (state.nukeThreat) return false;
    if (state.safeMode) return true;
    if (state.criticalHurt) return false;
    if (state.expired) return true;
    if (state.structuresHurt && state.age < CONTACT_TAIL) return false;
    return true;
}

function bodyCanBreak(parts) {
    if (!parts) return false;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part || !(part.hits > 0)) continue;
        if (part.type === 'attack' || part.type === 'ranged_attack' || part.type === 'work') return true;
    }
    return false;
}

function isPlayerBreacher(username, parts) {
    if (!username || username === 'Invader') return false;
    return bodyCanBreak(parts);
}

function structureUnderFire(hits, hitsMax, ranges) {
    if (!(hits < hitsMax)) return false;
    if (!ranges) return false;
    for (let i = 0; i < ranges.length; i++) {
        if (ranges[i] <= BREACH_RANGE) return true;
    }
    return false;
}

function nextLoadAction(view) {
    if (!view || !view.active || view.hubAlive) return 'clear';
    if (!view.inRoom) return 'moveRoom';
    if (view.carried > 0) return view.nearTerminal ? 'transfer' : 'moveTerminal';
    if (!(view.cargoAmount > 0)) return 'clear';
    return view.nearStorage ? 'withdraw' : 'moveStorage';
}

function roomText(name) {
    if (typeof roomLink === 'function') return roomLink(name);
    return name;
}

function roleOf(room) {
    const profile = room && room.memory && room.memory.colonyProfile;
    return (profile && profile.role) || '';
}

function criticalStructures(room) {
    const list = [];
    if (room.storage) list.push(room.storage);
    if (room.terminal) list.push(room.terminal);
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        if (spawns[i]) list.push(spawns[i]);
    }
    return list;
}

function rampartHitsAt(room, x, y) {
    const ramparts = room.ramparts || [];
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        if (!rampart || !rampart.pos) continue;
        if (rampart.pos.x === x && rampart.pos.y === y) return rampart.hits || 0;
    }
    return 0;
}

function playerBreachRanges(room, pos) {
    const hostiles = room.hostileCreeps || [];
    const ranges = [];
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos || !hostile.body) continue;
        const username = hostile.owner && hostile.owner.username;
        if (!isPlayerBreacher(username, hostile.body)) continue;
        ranges.push(pos.getRangeTo(hostile.pos));
    }
    return ranges;
}

function breachSnapshot(room) {
    const structs = criticalStructures(room);
    let criticalHurt = false;
    let structuresHurt = false;
    for (let i = 0; i < structs.length; i++) {
        const structure = structs[i];
        if (!structure || !structure.pos) continue;
        if (structure.hits < structure.hitsMax) structuresHurt = true;
        if (structureUnderFire(structure.hits, structure.hitsMax, playerBreachRanges(room, structure.pos))) {
            criticalHurt = true;
        }
    }
    return {criticalHurt, structuresHurt};
}

function nukeThreatens(room) {
    const eta = room.memory && room.memory.nuke;
    if (typeof eta !== 'number' || eta > NUKE_ETA) return false;
    const nukes = room.nukes || [];
    const structs = criticalStructures(room);
    for (let s = 0; s < structs.length; s++) {
        const structure = structs[s];
        if (!structure || !structure.pos) continue;
        const ranges = [];
        for (let n = 0; n < nukes.length; n++) {
            const nuke = nukes[n];
            if (!nuke || !nuke.pos || typeof nuke.timeToLand !== 'number') continue;
            if (nuke.timeToLand > NUKE_ETA) continue;
            ranges.push(nuke.pos.getRangeTo(structure.pos));
        }
        const incoming = stackedIncoming(ranges);
        if (!incoming) continue;
        const rampartHits = rampartHitsAt(room, structure.pos.x, structure.pos.y);
        if (armorFails(rampartHits, structure.hits, incoming)) return true;
    }
    return false;
}

function destCandidates(room, resource) {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const out = [];
    const need = minSend(resource);
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const dest = Game.rooms[name];
        if (!dest || !dest.terminal || !dest.controller || !dest.controller.my) continue;
        const free = dest.terminal.store.getFreeCapacity(resource);
        out.push({
            name,
            role: roleOf(dest),
            dist: Game.map.getRoomLinearDistance(room.name, name),
            free: free >= need ? free : 0,
            self: name === room.name,
            dangerous: !!(dest.memory && dest.memory.dangerousAttack),
            breaching: !!(dest.memory && dest.memory.breachEvac),
        });
    }
    return out;
}

function sendCargo(room) {
    const terminal = room.terminal;
    if (!terminal || terminal.cooldown) return false;
    const transfers = require('termTransfers');
    if (!transfers.canUseTerminal(room.name)) return false;
    const storageEnergy = (room.storage && room.storage.store && room.storage.store[energyKey()]) || 0;
    const cargo = pickCargo(terminal.store, storageEnergy, ENERGY_KEEP, FEE_RESERVE, RESOURCE_MAX, ENERGY_MAX);
    if (!cargo) return false;
    const dest = pickDest(destCandidates(room, cargo.resource));
    if (!dest) return false;
    const destRoom = Game.rooms[dest];
    const destFree = destRoom && destRoom.terminal
        ? destRoom.terminal.store.getFreeCapacity(cargo.resource)
        : 0;
    const energy = (terminal.store && terminal.store[energyKey()]) || 0;
    const amount = clampToFee(Math.min(cargo.amount, destFree), cargo.resource, energy, (n) => {
        return Game.market.calcTransactionCost(n, room.name, dest);
    });
    if (!amount) return false;
    if (terminal.send(cargo.resource, amount, dest) !== OK) return false;
    // Kind 'resource' arms the mineral reverse cooldown. Energy and battery
    // arm it on every kind, so the destination does not hand the pile back.
    transfers.markTerminalsUsed(room.name, dest, cargo.resource, 'resource');
    transfers.recordTransferEnergyCost(terminal, cargo.resource, amount, dest);
    if (typeof log !== 'undefined' && log.w) {
        log.w(`Breach evacuation: ${amount} ${cargo.resource} to ${roomText(dest)} from ${roomText(room.name)}`, 'EVAC');
    }
    return true;
}

function hubIsAlive(creeps) {
    if (!creeps) return false;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (!creep || !creep.memory || creep.memory.role !== 'hubManager') continue;
        if (creep.spawning || creep.ticksToLive < 5) continue;
        return true;
    }
    return false;
}

function summarizeLoader(creep, roomName) {
    const store = creep.store || {};
    const free = store.getFreeCapacity ? store.getFreeCapacity() : 0;
    const capacity = store.getCapacity ? store.getCapacity() : (creep.carryCapacity || 0);
    return {
        name: creep.name,
        role: creep.memory && creep.memory.role,
        spawning: !!creep.spawning,
        ttl: creep.ticksToLive || 0,
        inRoom: !!(creep.room && creep.room.name === roomName),
        recycling: !!(creep.memory && creep.memory.recycling),
        job: !!(creep.memory && (creep.memory.breachLoad || creep.memory.safeModeJob)),
        capacity,
        free,
    };
}

function pickLoader(creeps) {
    let best = null;
    let bestScore = -1;
    if (!creeps) return null;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (!creep || !creep.inRoom || creep.spawning || creep.recycling || creep.job) continue;
        if (creep.ttl < 50) continue;
        if (!LOAD_ROLES[creep.role]) continue;
        if (!(creep.capacity >= 100)) continue;
        let score = creep.role === 'hauler' || creep.role === 'miscHauler' ? 30 : 10;
        score += Math.min(creep.free || 0, 1000) / 1000;
        if (score > bestScore) {
            bestScore = score;
            best = creep.name;
        }
    }
    return best;
}

function assignLoader(room, creeps) {
    if (hubIsAlive(creeps)) {
        const stamped = room.memory._brCreep;
        const loader = stamped && Game.creeps && Game.creeps[stamped];
        if (loader && loader.memory) delete loader.memory.breachLoad;
        if (room.memory._brCreep) delete room.memory._brCreep;
        return;
    }
    const stamped = room.memory._brCreep;
    if (stamped && Game.creeps[stamped] && Game.creeps[stamped].memory.breachLoad) return;
    const summaries = [];
    for (let i = 0; i < (creeps ? creeps.length : 0); i++) summaries.push(summarizeLoader(creeps[i], room.name));
    const name = pickLoader(summaries);
    if (!name) {
        if (room.memory._brCreep) delete room.memory._brCreep;
        return;
    }
    const creep = Game.creeps[name];
    if (!creep) return;
    creep.memory.breachLoad = 1;
    room.memory._brCreep = name;
}

function clearLoad(creep) {
    if (creep.memory) delete creep.memory.breachLoad;
    const home = homeRoom(creep);
    if (home && home.memory && home.memory._brCreep === creep.name) delete home.memory._brCreep;
}

function homeRoom(creep) {
    const name = creep.memory && creep.memory.colony;
    if (name && Game.rooms[name]) return Game.rooms[name];
    return creep.room;
}

function carriedOf(creep) {
    const store = creep.store;
    if (!store) return 0;
    if (store.getUsedCapacity) return store.getUsedCapacity() || 0;
    let total = 0;
    eachAmount(store, (key, amount) => {
        total += amount;
    });
    return total;
}

function largestCarried(store) {
    let best = null;
    let bestAmt = 0;
    eachAmount(store, (key, amount) => {
        if (amount > bestAmt) {
            bestAmt = amount;
            best = key;
        }
    });
    return best;
}

function driveLoad(creep) {
    if (!creep || !creep.memory || !creep.memory.breachLoad) return false;
    const home = homeRoom(creep);
    // The room pass drops this job when a hub manager is alive. Until that
    // pass, a loader whose evacuation ended just stops.
    if (!home || !home.memory || !home.memory.breachEvac) {
        clearLoad(creep);
        return false;
    }
    const terminal = home.terminal;
    const storage = home.storage;
    const inRoom = creep.room && creep.room.name === home.name;
    const cargo = (storage && terminal)
        ? pickStorageCargo(
            storage.store,
            terminal.store,
            terminal.store.getFreeCapacity(),
            ENERGY_KEEP,
            FEE_RESERVE
        )
        : null;
    const action = nextLoadAction({
        active: true,
        hubAlive: false,
        inRoom,
        carried: carriedOf(creep),
        nearTerminal: !!(terminal && creep.pos && creep.pos.isNearTo(terminal)),
        nearStorage: !!(storage && creep.pos && creep.pos.isNearTo(storage)),
        cargoAmount: cargo ? cargo.amount : 0,
    });
    if (action === 'clear') {
        clearLoad(creep);
        return false;
    }
    if (action === 'moveRoom' || action === 'moveTerminal') {
        if (terminal && creep.shibMove) creep.shibMove(terminal);
        return true;
    }
    if (action === 'moveStorage') {
        if (storage && creep.shibMove) creep.shibMove(storage);
        return true;
    }
    if (action === 'transfer') {
        const resource = largestCarried(creep.store);
        if (resource && terminal) creep.transfer(terminal, resource);
        return true;
    }
    if (action === 'withdraw' && cargo && storage) {
        const free = creep.store && creep.store.getFreeCapacity ? creep.store.getFreeCapacity() : 0;
        const amount = Math.min(cargo.amount, free);
        if (amount > 0) creep.withdraw(storage, cargo.resource, Math.floor(amount));
        return true;
    }
    clearLoad(creep);
    return false;
}

function run(room, creeps) {
    if (!room || !room.memory || !room.controller || !room.controller.my) return;
    const terminal = room.terminal;
    const hasTerminal = !!(terminal && terminal.my !== false && terminal.isActive());
    const snap = hasTerminal ? breachSnapshot(room) : {criticalHurt: false, structuresHurt: false};
    const nukeThreat = hasTerminal ? nukeThreatens(room) : false;
    const safeMode = !!room.controller.safeMode;
    const charges = room.controller.safeModeAvailable || 0;
    const step = updateEvac(room.memory.breachEvac, {
        hasTerminal,
        nukeThreat,
        safeMode,
        charges,
        criticalHurt: snap.criticalHurt,
        structuresHurt: snap.structuresHurt,
    }, Game.time);
    if (step.ended) {
        delete room.memory.breachEvac;
        if (typeof log !== 'undefined' && log.a) {
            log.a(`${roomText(room.name)} breach evacuation ended`, 'EVAC');
        }
    }
    if (step.began) {
        room.memory.breachEvac = step.active;
        if (typeof log !== 'undefined' && log.w) {
            const why = nukeThreat ? 'nuke the rampart cannot absorb' : 'critical structure under fire, no safe-mode charge';
            log.w(`${roomText(room.name)} breach evacuation started (${why})`, 'EVAC');
        }
    }
    // module.evacuate is the engine: it ships by priority, carries storage and
    // empties the labs. This module only decides when a room is lost.
    const evac = require('module.evacuate');
    if (!room.memory.breachEvac) {
        const open = room.memory.evacuate;
        if (open && open.auto) evac.cancel(room, 'threat cleared');
        return;
    }
    if (!room.memory.evacuate) {
        evac.begin(room, {reason: nukeThreat ? 'nuke' : 'siege', auto: true});
    }
}

module.exports = {
    ENERGY_KEEP,
    FEE_RESERVE,
    RESOURCE_MAX,
    ENERGY_MAX,
    EVAC_TIMEOUT,
    CONTACT_TAIL,
    NUKE_ETA,
    nukeIncoming,
    stackedIncoming,
    armorFails,
    terminalEnergySendable,
    pickCargo,
    pickStorageCargo,
    clampToFee,
    pickDest,
    wanted,
    shouldClear,
    updateEvac,
    bodyCanBreak,
    isPlayerBreacher,
    structureUnderFire,
    nextLoadAction,
    hubIsAlive,
    pickLoader,
    run,
    driveLoad,
};
