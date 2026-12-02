/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Room evacuation: ship a room's stock to other owned rooms and keep the
 * room from taking new stock in.
 *
 * One Memory-driven mode, room.memory.evacuate = {reason, since, until?, keep?,
 * auto?, allowDemolish?}. Reasons: manual, rebuild, siege, nuke. Started from the
 * console (evacuateRoom), by the planner before it demolishes storage or
 * terminal (rebuildMayDemolish), or by module.breachEvac when a siege is lost
 * or a nuke the ramparts cannot absorb is about to land (auto: true, cleared
 * by breachEvac when its own trigger clears).
 *
 * While the mode is on:
 *  - termTransfers.canUseTerminal is false for the room, so no planner sends
 *    to or from it, and termRun skips it (no market buys, sells or balancing).
 *  - the terminal sends out here, by priority: T3 boosts, other compounds,
 *    power, ops, commodities, base minerals, battery, energy last. Each send
 *    goes to the cheapest receiving room with space that is not evacuating.
 *  - the hub manager (or one loader hauler) moves storage onto the terminal,
 *    and one loader hauler empties labs, factory, power spawn and nuker
 *    minerals onto the terminal.
 *  - only keep (energy, default by reason) stays in storage + terminal.
 *  - lab and factory production stop, no new upgraders spawn, power and nuker
 *    feeds stop.
 *
 * CPU: nothing here scans a room on a quiet tick. A room in the mode checks
 * its terminal cooldown each tick and does the real work about every 10
 * ticks. Decision helpers below stay free of Game so the harness can run them.
 */

'use strict';

const ENERGY = 'energy';
const BATTERY = 'battery';
const POWER = 'power';
const OPS = 'ops';

const FEE_RESERVE = 5000;
const DEST_HEADROOM = 20000;
const RESOURCE_MIN = 100;
const ENERGY_MIN = 1000;
const STATUS_INTERVAL = 10;
const RETRY_WAIT = 5;
const MAX_TRIES = 8;
const DEMOLISH_RESIDUE = 2000;
const NUKE_ETA = 1500;
const LOAD_ROLES = {hauler: 1, remoteHauler: 1, miscHauler: 1, drone: 1, fuelTruck: 1};
const LOG_TAG = 'EVAC';

// Energy left in storage + terminal, by reason. Fees are paid out of the
// terminal first and are not held back by this.
// A rebuild keeps its energy: the new core is built from it. Only what a
// terminal cannot hold (and the room does not need) ships out.
// Energy left in storage + terminal, by reason. Fees are paid out of the
// terminal first and are not held back by this.
// A rebuild keeps its energy: the new core is built from it. Only what a
// terminal cannot hold (and the room does not need) ships out.
const REBUILD_KEEP = 200000;
const DEFAULT_KEEP = {manual: 20000, rebuild: REBUILD_KEEP, siege: 30000, nuke: 20000};
>>>>>>> origin/dev
const REASONS = {manual: 1, rebuild: 1, siege: 1, nuke: 1};
=======
// Energy left in storage + terminal, by reason. Fees are paid out of the
// terminal first and are not held back by this.
// A rebuild keeps its energy: the new core is built from it. Only what a
// terminal cannot hold (and the room does not need) ships out.
const REBUILD_KEEP = 200000;
const DEFAULT_KEEP = {manual: 20000, rebuild: REBUILD_KEEP, siege: 30000, nuke: 20000};
>>>>>>> origin/dev
const REASONS = {manual: 1, rebuild: 1, siege: 1, nuke: 1};

const T3_BOOSTS = new Set(['XUH2O', 'XUHO2', 'XKH2O', 'XKHO2', 'XLH2O', 'XLHO2', 'XZH2O', 'XZHO2', 'XGH2O', 'XGHO2']);
const COMPOUNDS = new Set([
    'UH', 'UO', 'KH', 'KO', 'LH', 'LO', 'ZH', 'ZO', 'GH', 'GO',
    'UH2O', 'UHO2', 'KH2O', 'KHO2', 'LH2O', 'LHO2', 'ZH2O', 'ZHO2', 'GH2O', 'GHO2',
    'OH', 'ZK', 'UL', 'G',
]);
const BASE_MINERALS = new Set(['H', 'O', 'U', 'L', 'K', 'Z', 'X']);

// Lower ships first.
function resourceClass(resource) {
    if (resource === ENERGY) return 7;
    if (resource === BATTERY) return 6;
    if (T3_BOOSTS.has(resource)) return 0;
    if (COMPOUNDS.has(resource)) return 1;
    if (resource === POWER) return 2;
    if (resource === OPS) return 3;
    if (BASE_MINERALS.has(resource)) return 5;
    return 4;
}

function minSend(resource) {
    return resource === ENERGY ? ENERGY_MIN : RESOURCE_MIN;
}

function energyKeep(mem) {
    const keep = mem && mem.keep;
    if (typeof keep === 'number') return Math.max(0, keep);
    if (keep && typeof keep.energy === 'number') return Math.max(0, keep.energy);
    const reason = mem && mem.reason;
    return DEFAULT_KEEP[reason] != null ? DEFAULT_KEEP[reason] : DEFAULT_KEEP.manual;
}

// Energy the terminal may spend on a send (payload when the payload is energy,
// plus the fee for any resource). It has to be sitting in the terminal, and it
// cannot take storage + terminal energy below keep.
function spendableEnergy(terminalEnergy, storageEnergy, mem) {
    const have = terminalEnergy || 0;
    const spare = have + (storageEnergy || 0) - energyKeep(mem);
    return Math.min(have, Math.max(0, spare));
}

function resourceKeep(mem, resource) {
    if (resource === ENERGY) return energyKeep(mem);
    const keep = mem && mem.keep;
    if (keep && typeof keep === 'object' && typeof keep[resource] === 'number') return Math.max(0, keep[resource]);
    return 0;
}

function usedOf(store, resource) {
    const v = store && store[resource];
    return typeof v === 'number' && v > 0 ? v : 0;
}

// [resource, amount] pairs with amount > 0, ship order: class, then biggest.
function sortedEntries(store) {
    const out = [];
    if (!store) return out;
    for (const key in store) {
        const amount = store[key];
        if (typeof amount === 'number' && amount > 0) out.push([key, amount]);
    }
    out.sort((a, b) => {
        const rank = resourceClass(a[0]) - resourceClass(b[0]);
        if (rank !== 0) return rank;
        return b[1] - a[1];
    });
    return out;
}

// What the terminal could ship, in order. Energy is last, and is only offered
// when nothing else is waiting in storage or the loaders' structures.
function sendCandidates(terminalStore, storageStore, mem, otherPending) {
    const out = [];
    const entries = sortedEntries(terminalStore);
    for (let i = 0; i < entries.length; i++) {
        const resource = entries[i][0];
        if (resource === ENERGY) continue;
        const avail = entries[i][1] - resourceKeep(mem, resource);
        if (avail >= RESOURCE_MIN) out.push({resource, amount: Math.floor(avail)});
    }
    if (!otherPending) {
        const terminalEnergy = usedOf(terminalStore, ENERGY);
        const total = terminalEnergy + usedOf(storageStore, ENERGY);
        const spare = Math.max(0, total - energyKeep(mem));
        const amount = Math.floor(Math.min(spare, terminalEnergy));
        if (amount >= ENERGY_MIN) out.push({resource: ENERGY, amount});
    }
    return out;
}

// Shrink a shipment until spendable energy can pay the fee (and the payload
// when the payload is energy). `energy` is that spendable budget.
function clampToFee(amount, resource, energy, feeFor) {
    const floor = minSend(resource);
    let n = Math.floor(amount || 0);
    const have = energy || 0;
    if (n < floor || have <= 0 || typeof feeFor !== 'function') return 0;
    while (n >= floor) {
        const fee = feeFor(n) || 0;
        const need = (resource === ENERGY ? n : 0) + fee;
        if (need <= have) return n;
        const next = Math.floor(n * 0.75);
        if (next === n) return 0;
        n = next;
    }
    return 0;
}

// Best receiving room. cands: {name, role, free, self, evacuating, dangerous,
// nuked, pressured}. free is room left for this resource after headroom.
// Rank: not pressured, then room for the whole shipment, then the lowest fee
// per unit (a core room is discounted), then the most space.
function chooseReceiver(cands, resource, amount, feeFor) {
    let best = null;
    if (!cands) return null;
    const floor = minSend(resource);
    for (let i = 0; i < cands.length; i++) {
        const c = cands[i];
        if (!c || c.self || c.evacuating || c.dangerous || c.nuked) continue;
        if (!(c.free >= floor)) continue;
        const eff = Math.min(amount, c.free);
        const fee = typeof feeFor === 'function' ? (feeFor(eff, c.name) || 0) : 0;
        const unit = (fee / eff) * (c.role === 'core' ? 0.85 : 1);
        const rec = {
            name: c.name,
            free: c.free,
            amount: Math.floor(eff),
            pressured: c.pressured ? 1 : 0,
            partial: c.free >= amount ? 0 : 1,
            unit,
        };
        if (!best) {
            best = rec;
            continue;
        }
        if (rec.pressured !== best.pressured) {
            if (rec.pressured < best.pressured) best = rec;
            continue;
        }
        if (rec.partial !== best.partial) {
            if (rec.partial < best.partial) best = rec;
            continue;
        }
        if (Math.abs(rec.unit - best.unit) > 1e-9) {
            if (rec.unit < best.unit) best = rec;
            continue;
        }
        if (rec.free > best.free) best = rec;
    }
    return best;
}

// One send, or null. destsFor(resource) returns the receiving candidates with
// free space for that resource. feeFor(amount, destName) is the energy fee.
function planSend(candidates, terminalEnergy, destsFor, feeFor) {
    const tries = Math.min(MAX_TRIES, candidates ? candidates.length : 0);
    for (let i = 0; i < tries; i++) {
        const cand = candidates[i];
        const dest = chooseReceiver(destsFor(cand.resource), cand.resource, cand.amount, feeFor);
        if (!dest) continue;
        let amount = Math.min(cand.amount, dest.amount);
        amount = clampToFee(amount, cand.resource, terminalEnergy, (n) => feeFor(n, dest.name));
        if (amount < minSend(cand.resource)) continue;
        return {resource: cand.resource, amount, dest: dest.name};
    }
    return null;
}

// Storage onto the terminal, one load. Fee energy first (it ignores keep, a
// send cannot go out dry), then non-energy by priority, then energy above
// keep once nothing else is left.
function planStoreMove(storageStore, terminalStore, terminalFree, mem) {
    if (!(terminalFree > 0)) return null;
    const storageEnergy = usedOf(storageStore, ENERGY);
    const terminalEnergy = usedOf(terminalStore, ENERGY);
    if (terminalEnergy < FEE_RESERVE && storageEnergy > 0) {
        const amount = Math.floor(Math.min(FEE_RESERVE - terminalEnergy, storageEnergy, terminalFree));
        if (amount >= RESOURCE_MIN) return {resource: ENERGY, amount, fee: true};
    }
    const entries = sortedEntries(storageStore);
    for (let i = 0; i < entries.length; i++) {
        const resource = entries[i][0];
        if (resource === ENERGY) continue;
        const avail = entries[i][1] - resourceKeep(mem, resource);
        const amount = Math.floor(Math.min(avail, terminalFree));
        if (amount >= RESOURCE_MIN) return {resource, amount};
    }
    // The storage is the one being replaced (it moves last): everything it
    // holds goes onto the terminal, which keeps it for the new storage.
    if (mem && mem.reason === 'rebuild' && mem.relocate === 'storage') {
        const all = Math.floor(Math.min(storageEnergy, terminalFree));
        return all >= ENERGY_MIN ? {resource: ENERGY, amount: all} : null;
    }
    const spare = storageEnergy + terminalEnergy - energyKeep(mem);
    const amount = Math.floor(Math.min(storageEnergy, spare - terminalEnergy, terminalFree));
    if (amount >= ENERGY_MIN) return {resource: ENERGY, amount};
    return null;
}

// The terminal is the one being replaced (it moves before the storage): its
// energy goes onto the storage, which stays stocked. Fee energy stays while
// other stock is still waiting to ship out of it.
function planTerminalMove(terminalStore, storageFree, mem) {
    if (!mem || mem.reason !== 'rebuild' || mem.relocate !== 'terminal') return null;
    if (!(storageFree > 0)) return null;
    let waiting = false;
    const entries = sortedEntries(terminalStore);
    for (let i = 0; i < entries.length; i++) {
        if (entries[i][0] !== ENERGY && entries[i][1] - resourceKeep(mem, entries[i][0]) >= RESOURCE_MIN) waiting = true;
    }
    const spare = usedOf(terminalStore, ENERGY) - (waiting ? FEE_RESERVE : 0);
    const amount = Math.floor(Math.min(spare, storageFree));
    return amount >= ENERGY_MIN ? {resource: ENERGY, amount} : null;
}

// Stock still to ship out of a room, from plain stores. energy counts only
// above keep.
function remainingStock(stores, mem) {
    let other = 0;
    let energy = 0;
    for (let i = 0; i < stores.length; i++) {
        const s = stores[i];
        if (!s || !s.store) continue;
        for (const key in s.store) {
            const amount = s.store[key];
            if (!(amount > 0)) continue;
            if (key === ENERGY) {
                if (s.energy) energy += amount;
                continue;
            }
            const avail = amount - resourceKeep(mem, key);
            if (avail >= RESOURCE_MIN) other += avail;
        }
    }
    const spare = Math.max(0, energy - energyKeep(mem));
    return {other, energy: spare >= ENERGY_MIN ? spare : 0};
}

// What a loader may take out of one source structure. kind picks the rule:
// lab, factory, powerSpawn, nuker. Energy stays (nuker and power spawn energy
// is a charge, lab energy is working stock).
function sourceItems(kind, store, mem) {
    const out = [];
    const entries = sortedEntries(store);
    for (let i = 0; i < entries.length; i++) {
        const resource = entries[i][0];
        if (resource === ENERGY) continue;
        if (kind === 'powerSpawn' && resource !== POWER) continue;
        if (kind === 'nuker' && resource !== 'G') continue;
        const avail = entries[i][1] - resourceKeep(mem, resource);
        if (avail >= RESOURCE_MIN) out.push({resource, amount: Math.floor(avail)});
    }
    return out;
}

// Best thing for the loader to pick up. sources: {id, kind, store, dist};
// the storage entry is only present when no hub manager is alive.
function pickLoad(sources, terminalStore, terminalFree, mem) {
    if (!(terminalFree > 0)) return null;
    let best = null;
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        let items;
        if (src.kind === 'storage') {
            const move = planStoreMove(src.store, terminalStore, terminalFree, mem);
            items = move ? [move] : [];
        } else {
            items = sourceItems(src.kind, src.store, mem);
        }
        for (let j = 0; j < items.length; j++) {
            const item = items[j];
            const rank = item.fee ? -1 : resourceClass(item.resource);
            const rec = {
                src: src.id,
                resource: item.resource,
                amount: Math.min(item.amount, terminalFree),
                rank,
                dist: src.dist || 0,
            };
            if (!best || rec.rank < best.rank
                || (rec.rank === best.rank && (rec.dist < best.dist
                    || (rec.dist === best.dist && rec.amount > best.amount)))) {
                best = rec;
            }
        }
    }
    return best;
}

function nextLoaderAction(v) {
    if (!v || !v.active) return 'clear';
    if (!v.inRoom) return 'moveRoom';
    if (v.carried > 0) return v.nearTerminal ? 'transfer' : 'moveTerminal';
    if (!v.item) return 'clear';
    return v.nearSource ? 'withdraw' : 'moveSource';
}

// Start-up, state and exit decisions, no Game.
function validReason(reason) {
    return REASONS[reason] ? reason : 'manual';
}

function shouldExpire(mem, time) {
    return !!(mem && mem.until && time >= mem.until);
}

function mayDemolish(mem, used) {
    if (!(used > DEMOLISH_RESIDUE)) return true;
    return !!(mem && mem.allowDemolish);
}

// ----- Game side -----

function roomText(name) {
    if (typeof roomLink === 'function') return roomLink(name);
    return name;
}

function say(level, msg) {
    if (typeof log !== 'undefined' && log[level]) log[level](msg, LOG_TAG);
}

function isActive(room) {
    return !!(room && room.memory && room.memory.evacuate);
}

function getState(room) {
    return room && room.memory && room.memory.evacuate;
}

function cancelBuyOrders(room) {
    const orders = (typeof Game !== 'undefined' && Game.market && Game.market.orders) || null;
    if (!orders) return 0;
    let n = 0;
    for (const id in orders) {
        const o = orders[id];
        if (o && o.roomName === room.name && o.type === 'buy') {
            if (Game.market.cancelOrder(id) === 0) n++;
        }
    }
    return n;
}

/**
 * Turn the mode on for a room. opts: reason, keep (energy number or
 * {energy, [resource]: n}), until (absolute tick), ticks (until = now + ticks),
 * auto, allowDemolish. Re-calling updates the options of a running evacuation.
 */
function begin(room, opts) {
    if (!room || !room.memory || !room.controller || !room.controller.my) return {ok: false, reason: 'not-owned'};
    if (!room.terminal) return {ok: false, reason: 'no-terminal'};
    const o = opts || {};
    const existing = room.memory.evacuate;
    const mem = existing || {reason: validReason(o.reason), since: Game.time};
    if (!existing && o.reason) mem.reason = validReason(o.reason);
    if (o.keep != null) mem.keep = o.keep;
    if (o.until) mem.until = o.until;
    else if (o.ticks > 0) mem.until = Game.time + o.ticks;
    if (o.auto) mem.auto = 1;
    if (o.allowDemolish != null) mem.allowDemolish = o.allowDemolish ? 1 : 0;
    if (o.relocate === 'storage' || o.relocate === 'terminal') mem.relocate = o.relocate;
    room.memory.evacuate = mem;
    if (!existing) {
        const cancelled = cancelBuyOrders(room);
        say('a', `${roomText(room.name)} evacuation started (${mem.reason}, keep ${energyKeep(mem)} energy`
            + `${cancelled ? ', ' + cancelled + ' buy orders cancelled' : ''})`);
    }
    return {ok: true, already: !!existing, state: mem};
}

function releaseLoader(room) {
    const name = room && room.memory && room.memory._evCreep;
    if (!name) return;
    const creep = typeof Game !== 'undefined' && Game.creeps && Game.creeps[name];
    if (creep && creep.memory) delete creep.memory.evacLoad;
    delete room.memory._evCreep;
}

/** Turn the mode off. Returns true when a state was removed. */
function cancel(room, why) {
    if (!room || !room.memory || !room.memory.evacuate) return false;
    releaseLoader(room);
    delete room.memory.evacuate;
    delete room.memory._evHub;
    say('a', `${roomText(room.name)} evacuation ended${why ? ' (' + why + ')' : ''}`);
    return true;
}

function roleOf(room) {
    const profile = room && room.memory && room.memory.colonyProfile;
    return (profile && profile.role) || '';
}

function capacityOf(name, fallback) {
    if (name === 'storage') return typeof STORAGE_CAPACITY === 'number' ? STORAGE_CAPACITY : fallback;
    return typeof TERMINAL_CAPACITY === 'number' ? TERMINAL_CAPACITY : fallback;
}

function receiverBase(room) {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const out = [];
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (name === room.name) continue;
        const dest = Game.rooms[name];
        if (!dest || !dest.terminal || !dest.controller || !dest.controller.my) continue;
        if (typeof dest.terminal.isActive === 'function' && !dest.terminal.isActive()) continue;
        const mem = dest.memory || {};
        const storage = dest.storage;
        const termCap = capacityOf('terminal', 300000);
        const storCap = capacityOf('storage', 1000000);
        const pressured = storage
            ? storage.store.getFreeCapacity() < storCap * 0.1
            : dest.terminal.store.getFreeCapacity() < termCap * 0.15;
        out.push({
            name,
            role: roleOf(dest),
            terminal: dest.terminal,
            self: false,
            evacuating: !!(mem.evacuate || mem.breachEvac),
            dangerous: !!mem.dangerousAttack,
            nuked: typeof mem.nuke === 'number' && mem.nuke <= NUKE_ETA,
            pressured,
        });
    }
    return out;
}

function sendStep(room, mem, otherPending) {
    const terminal = room.terminal;
    if (!terminal || terminal.cooldown) return false;
    if (typeof terminal.isActive === 'function' && !terminal.isActive()) return false;
    const storageStore = room.storage && room.storage.store;
    const cands = sendCandidates(terminal.store, storageStore, mem, otherPending);
    if (!cands.length) return false;
    const base = receiverBase(room);
    if (!base.length) return false;
    const destsFor = (resource) => {
        const out = [];
        for (let i = 0; i < base.length; i++) {
            const b = base[i];
            const free = b.terminal.store.getFreeCapacity(resource) - DEST_HEADROOM;
            out.push({
                name: b.name, role: b.role, self: false, evacuating: b.evacuating,
                dangerous: b.dangerous, nuked: b.nuked, pressured: b.pressured,
                free: free > 0 ? free : 0,
            });
        }
        return out;
    };
    const feeFor = (amount, dest) => Game.market.calcTransactionCost(amount, room.name, dest);
    const terminalEnergy = usedOf(terminal.store, ENERGY);
    const storageEnergy = usedOf(storageStore, ENERGY);
    const energy = spendableEnergy(terminalEnergy, storageEnergy, mem);
    const plan = planSend(cands, energy, destsFor, feeFor);
    if (!plan) return false;
    if (terminal.send(plan.resource, plan.amount, plan.dest) !== (typeof OK !== 'undefined' ? OK : 0)) return false;
    const transfers = require('termTransfers');
    transfers.markTerminalsUsed(room.name, plan.dest, plan.resource, 'resource');
    transfers.recordTransferEnergyCost(terminal, plan.resource, plan.amount, plan.dest);
    mem.sent = (mem.sent || 0) + plan.amount;
    mem.last = Game.time;
    say('i', `Evacuate: ${plan.amount} ${plan.resource} to ${roomText(plan.dest)} from ${roomText(room.name)}`);
    return true;
}

function lootStructures(room) {
    const out = [];
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) if (labs[i] && labs[i].store) out.push({id: labs[i].id, kind: 'lab', obj: labs[i]});
    if (room.factory && room.factory.store) out.push({id: room.factory.id, kind: 'factory', obj: room.factory});
    if (room.powerSpawn && room.powerSpawn.store) out.push({id: room.powerSpawn.id, kind: 'powerSpawn', obj: room.powerSpawn});
    if (room.nuker && room.nuker.store) out.push({id: room.nuker.id, kind: 'nuker', obj: room.nuker});
    return out;
}

function hubIsAlive(creeps) {
    return require('module.breachEvac').hubIsAlive(creeps);
}

// Stock still to move, for status, the drained flag and the loader gate.
function stockView(room, mem, hubAlive) {
    const stores = [];
    if (room.terminal) stores.push({store: room.terminal.store, energy: true});
    if (room.storage) stores.push({store: room.storage.store, energy: true});
    const loot = lootStructures(room);
    for (let i = 0; i < loot.length; i++) {
        stores.push({store: loot[i].obj.store, energy: false});
    }
    const all = remainingStock(stores, mem);
    // Non-energy outside the terminal still needs a carrier to the terminal.
    const away = [];
    if (room.storage) away.push({store: room.storage.store, energy: true});
    for (let i = 0; i < loot.length; i++) away.push({store: loot[i].obj.store, energy: false});
    const outside = remainingStock(away, mem);
    const lootOnly = [];
    for (let i = 0; i < loot.length; i++) lootOnly.push({store: loot[i].obj.store, energy: false});
    const lootStock = remainingStock(lootOnly, mem);
    return {
        left: all.other + all.energy,
        other: all.other,
        energy: all.energy,
        outsideOther: outside.other,
        lootOther: lootStock.other,
        hubAlive,
    };
}

function pickLoaderName(room, creeps) {
    const summaries = [];
    for (let i = 0; i < (creeps ? creeps.length : 0); i++) {
        const c = creeps[i];
        if (!c || !c.memory) continue;
        const store = c.store || {};
        summaries.push({
            name: c.name,
            role: c.memory.role,
            spawning: !!c.spawning,
            ttl: c.ticksToLive || 0,
            inRoom: !!(c.room && c.room.name === room.name),
            recycling: !!c.memory.recycling,
            job: !!(c.memory.breachLoad || c.memory.safeModeJob || c.memory.evacLoad),
            capacity: store.getCapacity ? store.getCapacity() : 0,
            free: store.getFreeCapacity ? store.getFreeCapacity() : 0,
        });
    }
    return require('module.breachEvac').pickLoader(summaries);
}

function assignLoader(room, creeps, need) {
    const stamped = room.memory._evCreep;
    const have = stamped && Game.creeps[stamped];
    if (!need) {
        if (have) releaseLoader(room);
        return;
    }
    if (have && have.memory.evacLoad) return;
    const name = pickLoaderName(room, creeps || []);
    if (!name || !Game.creeps[name]) {
        if (stamped) delete room.memory._evCreep;
        return;
    }
    Game.creeps[name].memory.evacLoad = 1;
    room.memory._evCreep = name;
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
    return 0;
}

function largestCarried(store) {
    const entries = sortedEntries(store);
    return entries.length ? entries[0][0] : null;
}

function loaderSources(home, creep, hubAlive) {
    const sources = [];
    if (home.storage && !hubAlive) {
        sources.push({id: home.storage.id, kind: 'storage', store: home.storage.store, obj: home.storage});
    }
    const loot = lootStructures(home);
    for (let i = 0; i < loot.length; i++) sources.push({id: loot[i].id, kind: loot[i].kind, store: loot[i].obj.store, obj: loot[i].obj});
    for (let i = 0; i < sources.length; i++) {
        sources[i].dist = creep.pos && sources[i].obj.pos ? creep.pos.getRangeTo(sources[i].obj.pos) : 0;
    }
    return sources;
}

/** Drive a creep carrying memory.evacLoad. True when it took the tick. */
function driveLoad(creep) {
    if (!creep || !creep.memory || !creep.memory.evacLoad) return false;
    const home = homeRoom(creep);
    const mem = home && home.memory && home.memory.evacuate;
    if (!mem || !home.terminal) {
        delete creep.memory.evacLoad;
        return false;
    }
    const terminal = home.terminal;
    const inRoom = !!(creep.room && creep.room.name === home.name);
    const carried = carriedOf(creep);
    const hubAlive = !!home.memory._evHub;
    let item = null;
    let target = null;
    if (inRoom && !(carried > 0)) {
        const sources = loaderSources(home, creep, hubAlive);
        item = pickLoad(sources, terminal.store, terminal.store.getFreeCapacity(), mem);
        if (item) target = Game.getObjectById(item.src);
    }
    const action = nextLoaderAction({
        active: true,
        inRoom,
        carried,
        nearTerminal: !!(creep.pos && creep.pos.isNearTo(terminal)),
        item,
        nearSource: !!(target && creep.pos && creep.pos.isNearTo(target)),
    });
    if (action === 'clear') {
        delete creep.memory.evacLoad;
        if (home.memory._evCreep === creep.name) delete home.memory._evCreep;
        return false;
    }
    if (action === 'moveRoom' || action === 'moveTerminal') {
        if (creep.shibMove) creep.shibMove(terminal);
        return true;
    }
    if (action === 'moveSource') {
        if (target && creep.shibMove) creep.shibMove(target);
        return true;
    }
    if (action === 'transfer') {
        const resource = largestCarried(creep.store);
        if (resource) creep.transfer(terminal, resource);
        return true;
    }
    if (action === 'withdraw' && target && item) {
        const free = creep.store && creep.store.getFreeCapacity ? creep.store.getFreeCapacity() : 0;
        const amount = Math.floor(Math.min(item.amount, free));
        if (amount > 0) creep.withdraw(target, item.resource, amount);
        return true;
    }
    delete creep.memory.evacLoad;
    return false;
}

/**
 * Hub manager task: storage to terminal. Same shape as the warehouse tasks
 * the hub already runs. Null when nothing is left for a hub to carry.
 */
function planHubTask(room, carry) {
    const mem = getState(room);
    if (!mem || !room.storage || !room.terminal) return null;
    if (mem.reason === 'rebuild' && mem.relocate === 'terminal') {
        const back = planTerminalMove(room.terminal.store, room.storage.store.getFreeCapacity(), mem);
        if (!back) return null;
        return {
            withdrawTarget: room.terminal.id,
            deliveryTarget: room.storage.id,
            resource: back.resource,
            amount: (carry || 0) > 0 ? Math.min(back.amount, carry) : back.amount,
        };
    }
    const move = planStoreMove(room.storage.store, room.terminal.store, room.terminal.store.getFreeCapacity(), mem);
    if (!move) return null;
    const cap = carry || 0;
    return {
        withdrawTarget: room.storage.id,
        deliveryTarget: room.terminal.id,
        resource: move.resource,
        amount: cap > 0 ? Math.min(move.amount, cap) : move.amount,
    };
}

function updateStatus(room, mem, creeps) {
    const hubAlive = hubIsAlive(creeps);
    room.memory._evHub = hubAlive ? 1 : 0;
    const view = stockView(room, mem, hubAlive);
    mem.left = Math.floor(view.left);
    mem.leftOther = Math.floor(view.other);
    mem.outside = Math.floor(view.outsideOther);
    const drained = view.left === 0;
    if (drained && !mem.drainedAt) {
        mem.drainedAt = Game.time;
        say('a', `${roomText(room.name)} evacuation drained (${mem.sent || 0} shipped)`);
    } else if (!drained && mem.drainedAt) {
        delete mem.drainedAt;
    }
    return view;
}

/**
 * Per-tick entry, called from main.colony only for rooms with the mode on.
 */
function run(room, creeps) {
    const mem = getState(room);
    if (!mem) return;
    if (!room.controller || !room.controller.my) {
        delete room.memory.evacuate;
        return;
    }
    if (shouldExpire(mem, Game.time)) {
        cancel(room, 'time limit');
        return;
    }
    // A rebuild evacuation lives as long as the rebuild.
    if (mem.reason === 'rebuild' && !(room.memory.rebuild && room.memory.rebuild.on)) {
        cancel(room, 'rebuild ended');
        return;
    }
    if (!room.terminal) {
        cancel(room, 'no terminal left');
        return;
    }
    const phase = (room.name.charCodeAt(1) + room.name.charCodeAt(3)) % STATUS_INTERVAL;
    if (Game.time % STATUS_INTERVAL === phase || mem.left == null) {
        const view = updateStatus(room, mem, creeps);
        // The hub carries storage. The loader takes everything the hub cannot
        // reach, and storage too when no hub manager is alive.
        assignLoader(room, creeps, view.lootOther > 0 || (!view.hubAlive && view.left > 0));
    }
    if (mem.nextTry && mem.nextTry > Game.time) return;
    if (room.terminal.cooldown) return;
    const sent = sendStep(room, mem, (mem.outside || 0) > 0);
    if (!sent) mem.nextTry = Game.time + RETRY_WAIT;
    else delete mem.nextTry;
}

/**
 * Planner hook. True when this storage or terminal may be demolished. Starts
 * a rebuild evacuation if the structure still holds stock, and says no until
 * it is down to dust. Rooms that cannot evacuate (no terminal) are not held.
 */
function rebuildMayDemolish(room, structure) {
    if (!room || !structure || !structure.store) return true;
    const used = typeof structure.store.getUsedCapacity === 'function' ? structure.store.getUsedCapacity() : 0;
    const mem = getState(room);
    if (mayDemolish(mem, used)) return true;
    if (!mem) {
        const res = begin(room, {reason: 'rebuild', relocate: structure.structureType});
        if (!res.ok) return true;
    } else if (mem.reason === 'rebuild' && structure.structureType && mem.relocate !== structure.structureType) {
        begin(room, {relocate: structure.structureType});
    }
    return false;
}

function statusOf(room) {
    const mem = getState(room);
    if (!mem) return {room: room.name, active: false};
    const t = room.terminal;
    const s = room.storage;
    return {
        room: room.name,
        active: true,
        reason: mem.reason,
        ageTicks: Game.time - mem.since,
        until: mem.until || null,
        auto: !!mem.auto,
        allowDemolish: !!mem.allowDemolish,
        energyKeep: energyKeep(mem),
        drained: !!mem.drainedAt,
        left: mem.left == null ? null : mem.left,
        leftNonEnergy: mem.leftOther == null ? null : mem.leftOther,
        shipped: mem.sent || 0,
        lastSendTick: mem.last || null,
        loader: room.memory._evCreep || null,
        terminalUsed: t ? t.store.getUsedCapacity() : null,
        terminalEnergy: t ? usedOf(t.store, ENERGY) : null,
        storageUsed: s ? s.store.getUsedCapacity() : null,
        storageEnergy: s ? usedOf(s.store, ENERGY) : null,
    };
}

function consoleBegin(roomName, opts) {
    const room = Game.rooms[roomName];
    if (!room) return {ok: false, reason: 'no-vision'};
    let o = opts;
    if (typeof o === 'number') o = {keep: o};
    return begin(room, o || {});
}

function consoleCancel(roomName) {
    const room = Game.rooms[roomName];
    if (!room) return {ok: false, reason: 'no-vision'};
    return {ok: cancel(room, 'console')};
}

function consoleStatus(roomName) {
    if (roomName) {
        const room = Game.rooms[roomName];
        return room ? statusOf(room) : {ok: false, reason: 'no-vision'};
    }
    const out = [];
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (room && room.memory && room.memory.evacuate) out.push(statusOf(room));
    }
    return out;
}

module.exports = {
    FEE_RESERVE,
    DEST_HEADROOM,
    RESOURCE_MIN,
    ENERGY_MIN,
    DEFAULT_KEEP,
    REBUILD_KEEP,
    DEMOLISH_RESIDUE,
    NUKE_ETA,
    resourceClass,
    energyKeep,
    spendableEnergy,
    resourceKeep,
    sortedEntries,
    sendCandidates,
    clampToFee,
    chooseReceiver,
    planSend,
    planStoreMove,
    planTerminalMove,
    remainingStock,
    sourceItems,
    pickLoad,
    nextLoaderAction,
    validReason,
    shouldExpire,
    mayDemolish,
    isActive,
    begin,
    cancel,
    run,
    driveLoad,
    planHubTask,
    rebuildMayDemolish,
    statusOf,
    consoleBegin,
    consoleCancel,
    consoleStatus,
};
