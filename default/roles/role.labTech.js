/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const FactoryControl = require('module.factoryController');
const {
    getRoomKeepAmount,
    getOperationalProtectAmount,
    getPressureProtectAmount,
    getRoomOperationalNeed,
    getRoomUpgradeBoostNeed,
    boostSet,
    compressedSet,
    warehouseAmount,
    warehouseBag,
    isCombatT3Boost,
    combatExportFloor,
    combatWorkingStock,
    combatDefenseReserve,
    isCombatBufferRoom,
} = require('termKeep');
const {getCachedMyOrders} = require('termCache');
const {isCoreRoom, isLaunchRoom} = require('module.colonyProfile');
const {
    roomCanFillNuker,
    roomCanAffordNukerEnergy,
    nukerEnergySpare,
    roomCanProcessPower,
    noteNukerEnergyDeposit,
    towerFillFloor,
    lowestTowerUnder,
    TOWER_FILL_URGENT,
    roomTowerThreat
} = require('spawnFlow');
const {allyNeedAmount, allyNeedFingerprint, shouldStageAllyEnergy} = require('termTransfers');
const {hasLiveHubManager, hubManagerAdjacentTo} = require('spawnHub');
const boostClaim = require('module.boostClaim');
const {terminalEnergyFloor} = require('bodyHelpers');

const BALANCE_MIN_TRANSFER = 100;
// A haul that does not change tile or carry is not walking. Drop it so the
// next pass can take the boost fill. Long enough for one fatigue tick.
const TASK_STALL_TICKS = 20;
const SUPPLY_AVOID_TICKS = 60;
const STORAGE_ENERGY_RESERVE = 25000;
const BALANCE_KEEP_HYSTERESIS = 500;
const BATTERY_TERMINAL_SOFT_CAP = 2000;
const BATTERY_TRANSFER_MAX = 5000;
const ENERGY_TRANSFER_MAX = 15000;
const TERMINAL_EXPORT_CEILING = 5000;
const IDLE_TERMINAL_SLICE = 1000;
const ALLY_ENERGY_SEND_MIN = 5000;
const STORAGE_HEADROOM = 100000;
const TERMINAL_HEADROOM = 40000;
const BALANCE_DIRECTION_COOLDOWN = 50;
// Hub labs hold 3000. Urgent refill below LOW; keep topping until TARGET so
// one 1000-carry trip does not stop the feed at a single load.
const LAB_HUB_INPUT_LOW = 1000;
const LAB_HUB_INPUT_TARGET = 2500;
const LAB_OUTPUT_DRAIN_MIN = 500;
const LAB_OUTPUT_ENERGY_REFILL = 400;
const WAREHOUSE_PLAN_TTL = 200;
const WAREHOUSE_REBUILD_STAGGER = 25;
const EMP_NEED_TTL = 25;
const ENERGY_FP_BUCKET = 10000;
const USED_FP_BUCKET = 5000;

function warehouseStoreFp(store) {
    if (!store) return '0';
    const used = store.getUsedCapacity() || 0;
    const energy = store[RESOURCE_ENERGY] || 0;
    const free = store.getFreeCapacity() || 0;
    const cap = used + free;
    const near = cap > 0 && free < cap * 0.1 ? '1' : '0';
    return Math.floor(used / USED_FP_BUCKET) + ':' + Math.floor(energy / ENERGY_FP_BUCKET) + ':' + near;
}

function warehouseInventoryFp(room) {
    const factory = room.factory;
    let fp = warehouseStoreFp(room.storage && room.storage.store);
    fp += '|';
    fp += warehouseStoreFp(room.terminal && room.terminal.store);
    fp += '|';
    if (factory && factory.memory && factory.memory.producing) fp += factory.memory.producing;
    fp += '|';
    fp += allyNeedFingerprint();
    return fp;
}

function warehousePhase(roomName) {
    return ((roomName.charCodeAt(1) || 0) + (roomName.charCodeAt(3) || 0)) % WAREHOUSE_REBUILD_STAGGER;
}

function warehouseTaskFromCache(cached, cap) {
    if (!cached) return null;
    const src = Game.getObjectById(cached.withdrawTarget);
    const dest = Game.getObjectById(cached.deliveryTarget);
    if (!src || !dest || !(src.store[cached.resource] || 0)) return null;
    // Swap plans may target a full destination; their pickup frees the slot.
    if (!cached.swapReverse) {
        if (!dest.store) return null;
        const free = dest.store.getFreeCapacity(cached.resource);
        const room = typeof free === 'number' ? free : dest.store.getFreeCapacity();
        if (!(room >= BALANCE_MIN_TRANSFER)) return null;
    }
    const task = {
        withdrawTarget: cached.withdrawTarget,
        deliveryTarget: cached.deliveryTarget,
        resource: cached.resource,
        amount: cached.amount,
    };
    if (cached.swapReverse) task.swapReverse = cached.swapReverse;
    if (task.amount) task.amount = Math.min(task.amount, cap);
    return task;
}

let sellTargetTick = -1;
let sellTargetsByRoom = null;

function roomSellTargets(roomName) {
    if (sellTargetTick !== Game.time) {
        sellTargetTick = Game.time;
        sellTargetsByRoom = Object.create(null);
        const orders = getCachedMyOrders() || {};
        for (const id in orders) {
            const order = orders[id];
            if (!order || order.type !== ORDER_SELL || !order.roomName || !order.resourceType) continue;
            let byRes = sellTargetsByRoom[order.roomName];
            if (!byRes) byRes = sellTargetsByRoom[order.roomName] = Object.create(null);
            const amt = Math.min(order.remainingAmount || 0, REACTION_AMOUNT);
            if (amt > (byRes[order.resourceType] || 0)) byRes[order.resourceType] = amt;
        }
    }
    return sellTargetsByRoom[roomName] || (sellTargetsByRoom[roomName] = Object.create(null));
}

function empireRemoteNeed(skipRoom) {
    if (global._empNeedTick == null || Game.time - global._empNeedTick >= EMP_NEED_TTL) {
        global._empNeedTick = Game.time;
        const byRoom = Object.create(null);
        const rooms = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
        const upgradeTiers = (typeof BOOST_USE !== 'undefined' && BOOST_USE && BOOST_USE.upgrade) || [];
        for (let i = 0; i < rooms.length; i++) {
            const name = rooms[i];
            const dest = Game.rooms[name];
            if (!dest || !dest.terminal) continue;
            const needBag = Object.create(null);
            const addNeed = (res, amt) => {
                if (!res || !(amt > 0)) return;
                if (amt > (needBag[res] || 0)) needBag[res] = amt;
            };
            const structMem = dest.memory && dest.memory._structureMemory;
            if (structMem) {
                for (const id in structMem) {
                    const mem = structMem[id];
                    if (!mem) continue;
                    if (mem.itemNeeded) addNeed(mem.itemNeeded, REACTION_AMOUNT);
                    if (mem.neededBoost) addNeed(mem.neededBoost, mem.amount || 0);
                }
            }
            if (dest.memory.producingBoost) addNeed(dest.memory.producingBoost, REACTION_AMOUNT);
            if (dest.memory.neededCommodity) addNeed(dest.memory.neededCommodity, REACTION_AMOUNT);
            try {
                const standing = require('module.labRole').standingNeed(dest);
                if (standing) {
                    for (const res in standing) addNeed(res, standing[res]);
                }
            } catch (e) { /* standing need optional */ }
            // A reserved siege wave. Without this, T3 held in other rooms'
            // storage never reached a terminal, so nothing could send it.
            try {
                const reserved = require('siegeReserve').keepFor(name);
                if (reserved) {
                    for (const res in reserved) addNeed(res, reserved[res]);
                }
                // Spawn / staging room working stock. Surplus in another
                // room's storage can move without a fresh siege hold.
                if (require('siegeReserve').roomIsStaging(name)) {
                    const t3 = (typeof BOOST_USE !== 'undefined' && BOOST_USE) || {};
                    const kinds = ['heal', 'tough', 'ranged_attack', 'attack', 'move', 'dismantle'];
                    for (let k = 0; k < kinds.length; k++) {
                        const tiers = t3[kinds[k]];
                        if (tiers && tiers[0]) addNeed(tiers[0], combatWorkingStock(tiers[0]));
                    }
                }
            } catch (e) { /* reservation optional */
            }
            for (let u = 0; u < upgradeTiers.length; u++) {
                addNeed(upgradeTiers[u], getRoomUpgradeBoostNeed(dest, upgradeTiers[u]));
            }
            const haveBag = warehouseBag(dest) || Object.create(null);
            const bag = Object.create(null);
            for (const res in needBag) {
                const have = haveBag[res] || 0;
                if (have < needBag[res]) bag[res] = needBag[res] - have;
            }
            byRoom[name] = bag;
        }
        global._empNeedByRoom = byRoom;
    }
    const totals = Object.create(null);
    const byRoom = global._empNeedByRoom || {};
    for (const name in byRoom) {
        if (name === skipRoom) continue;
        const bag = byRoom[name];
        for (const res in bag) totals[res] = (totals[res] || 0) + bag[res];
    }
    return totals;
}

// True when the hub manager is already moving a combat T3 out of storage.
// Lab tech then leaves that haul alone.
function hubManagerStagingBoost(room) {
    const creeps = room && room.myCreeps;
    if (!creeps) return false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'hubManager') continue;
        const task = c.memory.warehouse;
        if (task && isCombatT3Boost(task.resource)) return true;
        const store = c.store;
        if (!store) continue;
        for (const res in store) {
            if (typeof store[res] === 'number' && store[res] > 0 && isCombatT3Boost(res)) return true;
        }
    }
    return false;
}


function hasLiveColonyHauler(room) {
    const creeps = room && room.myCreeps;
    if (!creeps) return false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'hauler') continue;
        if (!c.memory.colony || c.memory.colony === room.name) return true;
    }
    return false;
}

function noteEdCount(key) {
    if (typeof Memory === 'undefined' || !Memory) return;
    let ed = Memory._ed;
    if (!ed || ed.tick !== Game.time) {
        ed = Memory._ed = {tick: Game.time, drip: 0, full: 0, under: {}};
    }
    ed[key] = (ed[key] || 0) + 1;
}

// Diagnostic only: records that a live boost haul preempted the current task,
// with room, resource, and tick, so boost latency (completion - spawn) can be
// measured from a dojo run. Reuses the per-tick Memory._ed bag.
function noteBoostPreempt(room, haul, forced) {
    if (!haul || typeof Memory === 'undefined' || !Memory) return;
    noteEdCount('boostPreempt');
    const ed = Memory._ed;
    if (ed) {
        ed.lastBoostPreempt = {
            room: room && room.name,
            resource: haul.resource,
            forced: !!forced,
            tick: Game.time,
        };
    }
}

class RoleLabTech {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    // The live boost plan is shared by preemptLiveBoostHaul and findTask for
    // the length of this one pass only. Direct findTask callers outside a
    // pass always plan fresh.
    performRoleActions() {
        this._boostHaulScope = true;
        this._liveBoostHaulSet = false;
        this._liveBoostHaul = undefined;
        try {
            this.runRoleActions();
        } finally {
            this._boostHaulScope = false;
            this._liveBoostHaulSet = false;
            this._liveBoostHaul = undefined;
        }
    }

    runRoleActions() {
        // A live boost fill, and forceFill in particular, replaces a drain
        // that is still "valid" because the hub has leftover mineral.
        if (this.preemptLiveBoostHaul()) return;
        if (this.abandonStalledHaul()) {
            this.startNextBatch();
            return;
        }
        if (!this.creep.memory.tasks || !this.creep.memory.tasks.length) {
            this.startNextBatch();
            return;
        }

        // Drop tasks whose source vanished (pre-pickup) or destination vanished.
        // A hub that still feeds an unfinished boost claim is not a drain.
        // Picked-up tasks survive a missing source — the goods are already on us.
        this.creep.memory.tasks = this.creep.memory.tasks.filter(t => {
            if (!t.pickedUp && this.isLiveBoostSourceDrain(t)) return false;
            if (!Game.getObjectById(t.deliveryTarget)) return false;
            if (t.pickedUp) return true;
            const wt = Game.getObjectById(t.withdrawTarget);
            return wt && (wt instanceof Resource || (wt.store && wt.store[t.resource] > 0));
        });
        if (!this.creep.memory.tasks.length) {
            this.creep.memory.tasks = undefined;
            this.startNextBatch();
            return;
        }

        const pendingPickup = this.creep.memory.tasks.find(t => !t.pickedUp);
        if (pendingPickup && this.creep.store.getFreeCapacity() > 0) {
            if (this.dumpUnrelatedBeforeBoost(pendingPickup)) return true;
            return this.executePickup(pendingPickup);
        }

        const pendingDelivery = this.creep.memory.tasks.find(t => t.pickedUp && this.creep.store[t.resource] > 0);
        if (pendingDelivery) {
            if (this.dumpUnrelatedBeforeBoost(pendingDelivery)) return true;
            return this.executeDelivery(pendingDelivery);
        }

        if (this.creep.store.getUsedCapacity() > 0) {
            return this.fallbackDelivery();
        }

        this.creep.memory.tasks = undefined;
        this.startNextBatch();
    }

    // Mineral fill or a wrong-mineral empty for a claim. Energy top-ups do
    // not kick a haul that is already walking.
    // Planning is the cost (planHaul sweeps every claim, then a supplier
    // scan), and it used to run every tick for every LabTech. Plan only
    // when a preemption can actually happen:
    // - no task: startNextBatch -> findTask plans the live boost first.
    // - no live claim in the room: planHaul has nothing to return.
    // - a non-lab task only yields to a forceFill claim (haulPreempts).
    // - a task already filling or emptying a claim lab finishes first.
    // Bug bug-dev-qbf-s1-boost-slow (inv-bug-dev-qbf-s1-boost-slow-1, follow-ups
    // bug-20261202-152000757 / inv-bug-dev-qbf-s1-boost-slow-2 and
    // inv-bug-dev-qbf-s1-boost-slow-3): no code change was justified by the
    // evidence. Verify against the shipped b398 build (or later) with the dojo
    // qbf seed 1 check. Record the build SHA/tag, the spawn tick of lsq8671,
    // its boost completion tick, and latency = completion - spawn.
    // Close only if latency is <= 200. If it is still > 200, attach the failing
    // result/log before patching this path.
    // Follow-up bug-20261206-145404621 (base origin/dev, findings
    // inv-20261204-160704-209d3d): baseline dev fails identically and the dojo
    // output has suite-level 3/4 PASS only. Still needed before any change here:
    // per-case logs for sb63f-f6e6ee9d-harass-raid and sb63f-f6e6ee9d-qbf,
    // baseline dojo-base-bug-20261202-142451934 log lines for both suites, and
    // the qbf build SHA/tag, lsq8671 spawn tick, boost completion tick, and latency.
    preemptLiveBoostHaul() {
        const labs = this.room && this.room.labs;
        if (!labs || !labs.length || !this.creep || !this.creep.memory) return false;
        const tasks = this.creep.memory.tasks;
        const cur = tasks && tasks[0];
        if (!cur) return false;
        const claims = this.liveClaimState(labs);
        if (!claims.any) return false;
        if (!claims.forced && (!this.isLabHaul(cur) || this.servesLiveClaim(cur))) return false;
        const haul = this.liveBoostHaul();
        if (!haul || haul.resource === RESOURCE_ENERGY) return false;
        if (cur && cur.withdrawTarget === haul.withdrawTarget && cur.deliveryTarget === haul.deliveryTarget
            && cur.resource === haul.resource) return false;
        if (cur && !this.haulPreempts(cur, haul)) return false;
        noteBoostPreempt(this.room, haul, claims.forced);
        this.assignHaul(haul);
        return true;
    }

    // Same record boostClaim reads: the room bag when it carries the claim,
    // else lab.memory.
    claimRecord(lab) {
        const bag = lab.room && lab.room.memory && lab.room.memory._structureMemory;
        const fromRoom = bag && bag[lab.id];
        if (fromRoom && (fromRoom.neededBoost || !lab.memory)) return fromRoom;
        return lab.memory || fromRoom || null;
    }

    // One cheap pass over lab records: is any claim live, and is one forced.
    liveClaimState(labs) {
        let any = false;
        for (let i = 0; i < labs.length; i++) {
            const mem = labs[i] && this.claimRecord(labs[i]);
            if (!mem || !mem.neededBoost) continue;
            if (mem.forceFill) return {any: true, forced: true};
            any = true;
        }
        return {any: any, forced: false};
    }

    // The task is already the claim's own mineral haul: a fill of the
    // claimed mineral into its lab, or a wrong mineral out of a claim lab.
    servesLiveClaim(task) {
        if (!task || !task.resource || task.resource === RESOURCE_ENERGY) return false;
        const dest = Game.getObjectById(task.deliveryTarget);
        if (dest && dest.structureType === STRUCTURE_LAB) {
            const mem = this.claimRecord(dest);
            return !!(mem && mem.neededBoost === task.resource
                && (!dest.mineralType || dest.mineralType === task.resource));
        }
        const src = Game.getObjectById(task.withdrawTarget);
        if (src && src.structureType === STRUCTURE_LAB) {
            const mem = this.claimRecord(src);
            return !!(mem && mem.neededBoost && mem.neededBoost !== task.resource);
        }
        return false;
    }

    haulPreempts(task, haul) {
        if (this.haulIsForced(haul)) return true;
        return this.isLabHaul(task);
    }

    // Boost fill or emptying a claim lab. Other minerals in carry must be
    // deposited first so the fill is one reagent (dojo SB-24 seed 5).
    dumpUnrelatedBeforeBoost(task) {
        if (!task || !this.servesLiveClaim(task)) return false;
        // Empties bound for storage can carry mixed minerals home together.
        // Only a fill into a lab needs the carry cleared first.
        const dest = Game.getObjectById(task.deliveryTarget);
        if (dest && dest.structureType !== STRUCTURE_LAB) return false;
        const keep = task.resource;
        if (!this.unrelatedCarry(keep)) return false;
        return this.depositUnrelated(keep);
    }

    unrelatedCarry(keep) {
        const store = this.creep && this.creep.store;
        if (!store) return false;
        for (const res in store) {
            if (res === keep) continue;
            if ((store[res] || 0) > 0) return true;
        }
        return false;
    }

    depositUnrelated(keep) {
        const store = this.creep && this.creep.store;
        if (!store) return false;
        let resource;
        for (const res in store) {
            if (res === keep) continue;
            if ((store[res] || 0) > 0) {
                resource = res;
                break;
            }
        }
        if (!resource) return false;
        const labStructMem = this.room.memory && this.room.memory._structureMemory;
        const labs = this.room.labs || [];
        let deliveryTarget = null;
        for (let i = 0; i < labs.length; i++) {
            const s = labs[i];
            const mem = labStructMem && s && labStructMem[s.id];
            if (mem && mem.neededBoost === resource
                && this.labCanAcceptResource(s, resource)
                && (s.store.getUsedCapacity(resource) || 0) < (mem.amount || 0)) {
                deliveryTarget = s;
                break;
            }
        }
        if (!deliveryTarget) {
            const piles = [this.room.storage, this.room.terminal];
            for (let i = 0; i < piles.length; i++) {
                const s = piles[i];
                if (s && s.store && (s.store.getFreeCapacity() || 0) >= BALANCE_MIN_TRANSFER
                    && !(s.structureType === STRUCTURE_TERMINAL && this.isStructureNearFull(s))) {
                    deliveryTarget = s;
                    break;
                }
            }
            if (!deliveryTarget) deliveryTarget = this.room.storage || this.room.terminal;
        }
        if (!deliveryTarget) {
            this.creep.drop(resource);
            return true;
        }
        if (this.creep.pos.isNearTo(deliveryTarget)) {
            this.creep.transfer(deliveryTarget, resource);
        } else {
            this.creep.shibMove(deliveryTarget);
        }
        return true;
    }

    haulIsForced(haul) {
        if (!haul) return false;
        const lab = Game.getObjectById(haul.deliveryTarget) || Game.getObjectById(haul.withdrawTarget);
        const mem = lab && ((lab.room && lab.room.memory && lab.room.memory._structureMemory
            && lab.room.memory._structureMemory[lab.id]) || lab.memory);
        return !!(mem && mem.forceFill && mem.neededBoost === haul.resource);
    }

    isLabHaul(task) {
        if (!task) return false;
        const src = Game.getObjectById(task.withdrawTarget);
        const dest = Game.getObjectById(task.deliveryTarget);
        const lab = typeof STRUCTURE_LAB !== 'undefined' ? STRUCTURE_LAB : 'lab';
        return (src && src.structureType === lab) || (dest && dest.structureType === lab);
    }

    // Withdrawing a mineral a live claim still needs, out of the lab that
    // holds it, into storage. Leftover XLHO2 on the heal hub is this task.
    isLiveBoostSourceDrain(task) {
        if (!task || task.pickedUp) return false;
        const src = Game.getObjectById(task.withdrawTarget);
        const dest = Game.getObjectById(task.deliveryTarget);
        if (!src || src.structureType !== STRUCTURE_LAB) return false;
        const storeType = dest && dest.structureType;
        if (storeType !== STRUCTURE_STORAGE && storeType !== STRUCTURE_TERMINAL) return false;
        if (!task.resource || task.resource === RESOURCE_ENERGY) return false;
        const mem = (src.room && src.room.memory && src.room.memory._structureMemory
            && src.room.memory._structureMemory[src.id]) || src.memory;
        if (mem && mem.neededBoost === task.resource) return true;
        if (mem && mem.neededBoost && mem.neededBoost !== task.resource) return false;
        return this.boostClaimWants(task.resource);
    }

    assignHaul(haul) {
        delete this.creep.memory._haulSig;
        delete this.creep.memory._haulSigTick;
        this.creep.memory.tasks = this.batchTasks(haul);
        const pending = this.creep.memory.tasks && this.creep.memory.tasks.find(t => !t.pickedUp);
        if (pending && this.dumpUnrelatedBeforeBoost(pending)) return;
        if (pending && this.creep.store.getFreeCapacity() > 0) this.executePickup(pending);
    }

    // Same tile and same carry means the pickup never started. Drop it.
    abandonStalledHaul() {
        const tasks = this.creep.memory && this.creep.memory.tasks;
        const pos = this.creep && this.creep.pos;
        if (!tasks || !tasks.length || !pos) return false;
        const carry = this.creep.store && this.creep.store.getUsedCapacity ? (this.creep.store.getUsedCapacity() || 0) : 0;
        const sig = pos.x + ',' + pos.y + ':' + carry + ':' + (tasks[0].pickedUp ? 1 : 0) + ':' + tasks[0].withdrawTarget;
        const mem = this.creep.memory;
        if (mem._haulSig !== sig) {
            mem._haulSig = sig;
            mem._haulSigTick = Game.time;
            return false;
        }
        if (!(mem._haulSigTick > 0) || Game.time - mem._haulSigTick < TASK_STALL_TICKS) return false;
        // A pickup that never started means the walk to that supplier is blocked
        // (every tile beside it held by parked creeps). The same supplier was
        // re-picked each time and the tech stood still ~120 ticks while boost
        // claims starved (dojo SB-24 r14 s3/s8). Try the other warehouse first.
        if (!tasks[0].pickedUp && tasks[0].withdrawTarget) {
            mem._deadSupply = {id: tasks[0].withdrawTarget, until: Game.time + SUPPLY_AVOID_TICKS};
        }
        mem.tasks = undefined;
        delete mem._haulSig;
        delete mem._haulSigTick;
        return true;
    }

    startNextBatch() {
        const room = this.room;
        if (room._labTechNoTaskTick === Game.time) {
            this.creep.idleFor(5);
            return false;
        }
        const initial = this.findTask();
        if (!initial) {
            room._labTechNoTaskTick = Game.time;
            this.creep.idleFor(5);
            return false;
        }
        this.creep.memory.tasks = this.batchTasks(initial);
        const pendingPickup = this.creep.memory.tasks.find(t => !t.pickedUp);
        if (pendingPickup && this.dumpUnrelatedBeforeBoost(pendingPickup)) return true;
        if (pendingPickup && this.creep.store.getFreeCapacity() > 0) {
            this.executePickup(pendingPickup);
        }
        return true;
    }

    roomUnderTowerThreat() {
        return roomTowerThreat(this.room);
    }

    // A live colony hauler runs the moved duties. Count the skip only when a
    // duty would have been returned here.
    skipForHauler() {
        if (this.haulerDutyPlanner || !hasLiveColonyHauler(this.room)) return false;
        noteEdCount('dutyLabSkip');
        return true;
    }

    findBatteryConversionTask(factory, storage, terminal) {
        if (!factory) return null;
        if (FactoryControl.shouldContinueBatteryUnpack(this.room)) {
            const feed = this.findFactoryBatterySupply(factory, storage, terminal);
            if (feed) return feed;
            // Output energy has to leave or the next battery batch cannot load.
            const produced = factory.store[RESOURCE_ENERGY] || 0;
            if (produced > 0) {
                const dump = this.pickFactoryClogTarget(RESOURCE_ENERGY, storage, terminal);
                if (dump) {
                    return {
                        withdrawTarget: factory.id,
                        deliveryTarget: dump.id,
                        resource: RESOURCE_ENERGY,
                        amount: produced
                    };
                }
            }
            return null;
        }
        if (FactoryControl.shouldPackBatteries(this.room)
            && (!factory.memory.producing || factory.memory.producing === RESOURCE_BATTERY)) {
            return this.findFactoryPackEnergyTask(factory, storage, terminal);
        }
        return null;
    }

    findTowerFillTask(floor) {
        const tower = lowestTowerUnder(this.room, floor);
        if (!tower) return null;
        const supplier = this.pickBestSupplier(RESOURCE_ENERGY);
        if (!supplier || !(supplier.store[RESOURCE_ENERGY] > 0)) return null;
        return {
            withdrawTarget: supplier.id,
            deliveryTarget: tower.id,
            resource: RESOURCE_ENERGY,
            amount: tower.store.getFreeCapacity(RESOURCE_ENERGY)
        };
    }

    // Hub manager fills a power spawn only when it is standing next to it.
    // Off-hub spawns (common in dynamic rooms) are this creep's job.
    findPowerSpawnFeed(powerSpawn) {
        if (!powerSpawn || !roomCanProcessPower(this.room)) return null;
        if (hubManagerAdjacentTo(this.room, powerSpawn)) return null;
        const energyFree = powerSpawn.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
        if (energyFree > 1000) {
            const energySupplier = this.pickBestSupplier(RESOURCE_ENERGY);
            if (energySupplier && (energySupplier.store[RESOURCE_ENERGY] || 0) > 10000) {
                return {
                    withdrawTarget: energySupplier.id,
                    deliveryTarget: powerSpawn.id,
                    resource: RESOURCE_ENERGY,
                    amount: energyFree,
                };
            }
        }
        const powerFree = powerSpawn.store.getFreeCapacity(RESOURCE_POWER) || 0;
        if (powerFree > 50) {
            const powerSupplier = this.pickBestSupplier(RESOURCE_POWER);
            if (powerSupplier) {
                return {
                    withdrawTarget: powerSupplier.id,
                    deliveryTarget: powerSpawn.id,
                    resource: RESOURCE_POWER,
                    amount: powerFree,
                };
            }
        }
        return null;
    }

    findGroundCleanupTask(storeTarget) {
        if (!storeTarget) return null;
        const tombMineral = (t) => Object.keys(t.store).find(r => r !== RESOURCE_ENERGY && t.store[r] > 0);
        const drop = this.room.droppedResources.find(r => r.resourceType !== RESOURCE_ENERGY)
            || this.room.tombstones.find(t => tombMineral(t));
        if (!drop) return null;
        const res = drop.resourceType || tombMineral(drop);
        if (!res) return null;
        return {withdrawTarget: drop.id, deliveryTarget: storeTarget.id, resource: res};
    }

    findContainerCleanupTask(storeTarget, overfullOnly) {
        if (!storeTarget) return null;
        const resourceContainer = this.room.containers.find(s => {
            if (overfullOnly) {
                return s.store.getUsedCapacity() > s.store.getUsedCapacity(RESOURCE_ENERGY) && !s.store.getFreeCapacity();
            }
            return s.store.getUsedCapacity() > s.store.getUsedCapacity(RESOURCE_ENERGY);
        });
        if (!resourceContainer) return null;
        const res = Object.keys(resourceContainer.store).find(r => r !== RESOURCE_ENERGY && resourceContainer.store[r] > 0);
        if (!res) return null;
        return {withdrawTarget: resourceContainer.id, deliveryTarget: storeTarget.id, resource: res};
    }

    findNukerGhodiumTask(nuker) {
        if (!nuker || !(nuker.store.getFreeCapacity(RESOURCE_GHODIUM) > 0)) return null;
        const ghodiumStore = this.pickBestSupplier(RESOURCE_GHODIUM);
        if (!ghodiumStore) return null;
        return {
            withdrawTarget: ghodiumStore.id,
            deliveryTarget: nuker.id,
            resource: RESOURCE_GHODIUM,
            amount: nuker.store.getFreeCapacity(RESOURCE_GHODIUM)
        };
    }

    findFactoryResidueTask(factory, storage, terminal) {
        if (!factory || !(factory.store.getUsedCapacity() > 0)) return null;
        const contents = Object.keys(factory.store);
        for (let i = 0; i < contents.length; i++) {
            const res = contents[i];
            if (!(factory.store[res] > 0)) continue;

            if (res === RESOURCE_BATTERY && FactoryControl.shouldContinueBatteryUnpack(this.room)) continue;
            if (res === RESOURCE_ENERGY && FactoryControl.shouldPackBatteries(this.room)
                && !FactoryControl.shouldContinueBatteryUnpack(this.room)) continue;
            if (factory.memory.producing && COMMODITIES[factory.memory.producing] && COMMODITIES[factory.memory.producing].components[res]) continue;
            if (factory.memory.producing === res && factory.store[res] < 5000) continue;
            const dumpTarget = this.pickFactoryClogTarget(res, storage, terminal);
            if (!dumpTarget) continue;
            return {withdrawTarget: factory.id, deliveryTarget: dumpTarget.id, resource: res};
        }
        return null;
    }

    findFactoryRecipeFeedTask(factory, storage, terminal) {
        if (!factory || !factory.memory.producing) return null;
        const commodity = COMMODITIES[factory.memory.producing];
        if (!commodity) return null;
        const components = Object.entries(commodity.components).sort((a, b) => {
            if (a[0] === RESOURCE_BATTERY) return -1;
            if (b[0] === RESOURCE_BATTERY) return 1;
            return 0;
        });
        for (const [component] of components) {
            if (component === RESOURCE_BATTERY && !this.shouldFeedFactoryBatteries(factory)) continue;
            const supplier = [storage, terminal].find(s => s && s.store[component] > 0);
            if (!supplier) continue;
            const amount = this.getFactorySupplyAmount(factory, component, supplier);
            if (amount > 0) {
                return {
                    withdrawTarget: supplier.id,
                    deliveryTarget: factory.id,
                    resource: component,
                    amount
                };
            }
        }
        return null;
    }

    // Task prioritizer - Returns {withdrawTarget, deliveryTarget, resource, amount}
    findTask() {
        const labs = this.room.labs;
        const labStructMem = this.room.memory._structureMemory;
        const factory = this.room.factory;
        const storage = this.room.storage;
        const terminal = this.room.terminal;
        const powerSpawn = this.room.powerSpawn;
        const nuker = this.room.nuker;
        // Prefer the warehouse with working headroom. Nullable when both are
        // packed. Every branch that uses storeTarget.id must guard for null.
        const storeTarget = this.pickStoreTarget(storage, terminal);

        // A live boost claim is a creep standing at a lab. Battery packing,
        // tower top-ups, and hub reagent hauls used to run first, so the
        // mineral sat in storage while the claim stayed empty. Towers still
        // win while the room is under attack.
        if (this.room.memory && this.room.memory.dangerousAttack) {
            const attackTower = this.findTowerFillTask(this.roomUnderTowerThreat() ? towerFillFloor(this.room) : TOWER_FILL_URGENT);
            if (attackTower) return attackTower;
        }
        const liveBoost = this.liveBoostHaul();
        if (liveBoost) return liveBoost;

        // Unpacking is how a dry room gets energy back; packing is how a full
        // one frees storage. Both lose if tower top-ups run first. Live combat
        // still fills towers before either.
        if (!(this.room.memory && this.room.memory.dangerousAttack)) {
            const batteryTask = this.findBatteryConversionTask(factory, storage, terminal);
            if (batteryTask && !this.skipForHauler()) return batteryTask;
        }

        // Dry towers, and any tower that can still take a load while under attack.
        // Half-empty is ahead of decaying thorium. Haulers hold the peace top-up.
        const urgentTower = this.findTowerFillTask(this.roomUnderTowerThreat() ? towerFillFloor(this.room) : TOWER_FILL_URGENT);
        if (urgentTower) return urgentTower;

        // 2. Season Thorium — dropped piles decay and Thorium in a container
        // ages the pad. Drain to terminal (feeder send) before lab busywork.
        const thoriumTask = this.findThoriumHaulTask(storage, terminal);
        if (thoriumTask) return thoriumTask;

        // 3. Both stores packed — swap/export before lab busywork. Otherwise
        // a 0-space hub stays stuck feeding labs while minerals never reach the terminal.
        // Hub manager owns warehouse balance.
        if (storage && terminal && !hasLiveHubManager(this.room)
            && storage.store.getFreeCapacity() < BALANCE_MIN_TRANSFER
            && terminal.store.getFreeCapacity() < BALANCE_MIN_TRANSFER) {
            const stuck = this.findOverflowRelief(storage, terminal);
            if (stuck && (stuck.swapReverse || !this.skipForHauler())) return stuck;
        }

        // Unboost refunds sit on the tile beside the lab and decay. Boost
        // fills stay ahead of this so a live wave is not delayed.
        const refund = this.findLabRefundDrop(storeTarget);
        if (refund) return refund;

        // Power spawn burns 50 energy and 1 power per tick from the stockpile.
        // The hub manager only reaches a spawn it is standing on; otherwise this
        // haul is the feed. Placed above production labs so a busy lab room
        // still keeps the spawn topped up (one trip per ~20 ticks).
        const powerFeed = this.findPowerSpawnFeed(powerSpawn);
        if (powerFeed && !this.skipForHauler()) return powerFeed;

        // 3b. Energy overflow packing. Production labs otherwise occupy labTech
        // forever and the factory never gets the 600 energy it needs to pack.
        if (factory && FactoryControl.shouldPackBatteries(this.room)
            && !FactoryControl.shouldContinueBatteryUnpack(this.room)
            && (!factory.memory.producing || factory.memory.producing === RESOURCE_BATTERY)) {
            const packTask = this.findFactoryPackEnergyTask(factory, storage, terminal);
            if (packTask && !this.skipForHauler()) return packTask;
        }

        // 4. Lab hub feed beats store balancing. Filling labs from a stuffed
        // warehouse frees space; balancing first can starve reactions.
        if (this.room.memory.producingBoost) {
            const productionTask = this.findLabProductionTask(labs, labStructMem, storage, terminal);
            if (productionTask) return productionTask;
            if (storeTarget) {
                const outputClog = this.findLabOutputClogTask(labs, labStructMem, storeTarget);
                if (outputClog) return outputClog;
            }
        }
        const standingFill = this.findStandingFillTask(labs, labStructMem, storage, terminal);
        if (standingFill) return standingFill;
        const resourceNeededLabs = labs.filter(s => {
            const mem = labStructMem && labStructMem[s.id];
            return mem && mem.itemNeeded
                && this.hubLabNeedsFill(s, mem.itemNeeded);
        });
        const resourceNeededLab = _.min(resourceNeededLabs, s => s.store.getUsedCapacity(labStructMem[s.id].itemNeeded))
        if (resourceNeededLab && resourceNeededLab.id) {
            const resourceNeeded = labStructMem[resourceNeededLab.id].itemNeeded;
            const supplier = this.pickBestSupplier(resourceNeeded,
                this.getIdleLabSources(resourceNeeded, resourceNeededLab.id));
            if (supplier) return {
                withdrawTarget: supplier.id,
                deliveryTarget: resourceNeededLab.id,
                resource: resourceNeeded,
                amount: resourceNeededLab.store.getCapacity(resourceNeeded) - resourceNeededLab.store.getUsedCapacity(resourceNeeded)
            };
        }

        // 4b. Terminal energy above the export target goes home to storage.
        // Runs ahead of the hub-manager gate below, so an idle hub manager
        // cannot leave 250k+ energy parked in the terminal.
        if (storage && terminal) {
            const energyDrain = this.findTerminalEnergyDrain(storage, terminal);
            if (energyDrain) return energyDrain;
        }

        // 5. Either store under headroom — drain/overflow before nuker/factory
        // pack the last free slot. Dual-zero swap stays at 2.
        // Hub manager owns storage↔terminal warehouse when it is sitting on (0,0).
        if (storage && terminal && !hasLiveHubManager(this.room) && this.needsBalanceSpace(storage, terminal)) {
            const spaceTask = RoleLabTech.planWarehouseTask(this.room, this.creep.store.getCapacity() || 0);
            if (spaceTask) return spaceTask;
        }

        // 6. Ground cleanup — non-energy drops and mineral tombstones
        const groundTask = this.findGroundCleanupTask(storeTarget);
        if (groundTask && !this.skipForHauler()) return groundTask;

        // 7. Nuker ghodium (a live colony hauler runs this when present)
        const ghodiumTask = this.findNukerGhodiumTask(nuker);
        if (ghodiumTask && !this.skipForHauler()) return ghodiumTask;

        // 8. Mineral container overfull (no free capacity)
        const overfullTask = this.findContainerCleanupTask(storeTarget, true);
        if (overfullTask && !this.skipForHauler()) return overfullTask;

        // 9. Lab empties — wrong mineral / output product that should not sit
        // `amount` is included so batchTasks can size the rest of an empty
        // batch against remaining carry. Runtime executePickup re-clamps to
        // the lab's actual store, so a stale amount degrades to a partial
        // pickup rather than an error.
        if (storeTarget) {
            const producingBoost = this.room.memory.producingBoost;
            const hubIds = this.getHubLabIds();
            for (const lab of labs) {
                if (!lab.mineralType) continue;
                const mem = labStructMem && labStructMem[lab.id];
                if (this.holdBoostMineral(lab, mem)) continue;
                const itemNeeded = mem && mem.itemNeeded;
                const neededBoost = mem && mem.neededBoost;
                const outputClogged = producingBoost
                    && this.isLabOutputClogged(lab, producingBoost, hubIds, mem);
                if ((itemNeeded && lab.mineralType !== itemNeeded) ||
                    (neededBoost && lab.mineralType !== neededBoost) ||
                    outputClogged ||
                    (!itemNeeded && !neededBoost && (lab.mineralType !== producingBoost || lab.store[lab.mineralType] >= LAB_OUTPUT_DRAIN_MIN))) {
                    return {
                        withdrawTarget: lab.id,
                        deliveryTarget: storeTarget.id,
                        resource: lab.mineralType,
                        amount: lab.store[lab.mineralType]
                    };
                }
            }
        }

        // 10. Factory empties — residue not needed for current recipe
        if (factory) {
            const residue = this.findFactoryResidueTask(factory, storage, terminal);
            if (residue && !this.skipForHauler()) return residue;
        }

        // 11. Nuker energy from the stockpile (energyState 3). Afford from
        // total wealth (raw + batteries); packed rooms never hold 310k raw.
        // Leave the liquid operating target in the warehouse. Hub manager
        // fills a nuker it is standing next to and never walks.
        if (nuker && !hubManagerAdjacentTo(this.room, nuker) && roomCanFillNuker(this.room)) {
            const nukerEnergyNeed = nuker.store.getFreeCapacity(RESOURCE_ENERGY);
            const spare = nukerEnergySpare(this.room);
            if (nukerEnergyNeed > 0 && spare > 0 && roomCanAffordNukerEnergy(this.room, nukerEnergyNeed)) {
                const energySupplier = [storage, terminal].find(s => s && (s.store[RESOURCE_ENERGY] || 0) > 10000);
                if (energySupplier && !this.skipForHauler()) {
                    return {
                        withdrawTarget: energySupplier.id,
                        deliveryTarget: nuker.id,
                        resource: RESOURCE_ENERGY,
                        amount: Math.min(nukerEnergyNeed, spare)
                    };
                }
            }
        }

        // 12. Factory battery feed (unpack)
        if (factory && FactoryControl.shouldContinueBatteryUnpack(this.room)) {
            const batteryTask = this.findFactoryBatterySupply(factory, storage, terminal);
            if (batteryTask && !this.skipForHauler()) return batteryTask;
        }

        // 13. Factory supply — recipe inputs (a live colony hauler runs this when present)
        if (factory) {
            const recipe = this.findFactoryRecipeFeedTask(factory, storage, terminal);
            if (recipe && !this.skipForHauler()) return recipe;
        }

        // 14. Mineral container cleanup (has minerals, not necessarily full)
        const containerTask = this.findContainerCleanupTask(storeTarget, false);
        if (containerTask && !this.skipForHauler()) return containerTask;

        // 16. Routine storage/terminal balance (keep split, energy, export slices)
        if (!hasLiveHubManager(this.room)) {
            const allyExport = this.findAllyExportToTerminal(storage, terminal);
            if (allyExport && !(allyExport.resource === RESOURCE_ENERGY && this.skipForHauler())) return allyExport;
            const balancingTask = RoleLabTech.planWarehouseTask(this.room, this.creep.store.getCapacity() || 0);
            if (balancingTask) return balancingTask;
        } else if (storage && terminal && !hubManagerStagingBoost(this.room)) {
            // A live hub manager owns ordinary balancing. If it is not already
            // carrying the siege mineral, stage that export anyway — otherwise
            // the pile sits in storage for the whole hold.
            const siegeStage = this.findNetworkBoostExport(storage, terminal);
            if (siegeStage) return siegeStage;
        }

        // 17. Boost-lab energy backup after #3.
        const energySupplier = this.pickBestSupplier(RESOURCE_ENERGY);
        if (energySupplier && energySupplier.store[RESOURCE_ENERGY] > 5000) {
            for (const lab of labs) {
                if (!this.outputLabNeedsEnergy(lab)) continue;
                return {
                    withdrawTarget: energySupplier.id,
                    deliveryTarget: lab.id,
                    resource: RESOURCE_ENERGY,
                    amount: Math.min(
                        lab.store.getFreeCapacity(RESOURCE_ENERGY),
                        energySupplier.store[RESOURCE_ENERGY]
                    )
                };
            }
        }

        return null;
    }

    /**
     * Labs hold one mineral type. Energy is always fine; minerals only if empty or matching.
     */
    labCanAcceptResource(lab, resource) {
        if (!lab || !resource) return false;
        if (resource === RESOURCE_ENERGY) return true;
        const mems = this.room && this.room.memory && this.room.memory._structureMemory;
        const mem = (mems && mems[lab.id]) || lab.memory;
        // A live claim is being emptied of the previous mineral. Nothing
        // may pour that mineral back in while the claim stands.
        if (boostClaim.claimRejectsResource(mem, resource)) return false;
        return !lab.mineralType || lab.mineralType === resource;
    }

    // Minerals a live boost reservation still needs. One lab walk per room
    // per tick; findTask and the empty batch both read it.
    boostClaimWants(resource) {
        const room = this.room;
        if (!room || !resource) return false;
        if (room._boostWantTick !== Game.time || !room._boostWant) {
            const want = Object.create(null);
            const mems = room.memory && room.memory._structureMemory;
            const labs = room.labs || [];
            for (let i = 0; i < labs.length; i++) {
                const lab = labs[i];
                if (!lab) continue;
                const mem = (mems && mems[lab.id]) || lab.memory;
                if (!mem || !mem.neededBoost) continue;
                const live = (mem.requestors && mem.requestors.length)
                    || (mem.preReservedFor && mem.preReservedFor.length);
                if (live) want[mem.neededBoost] = 1;
            }
            room._boostWantTick = Game.time;
            room._boostWant = want;
        }
        return !!room._boostWant[resource];
    }

    // The reserved lab still has to shed a different mineral. Every other
    // pile of the boost stays put so the fill hauls it across, including
    // a hub lab whose reagent no longer matches.
    holdBoostMineral(lab, mem) {
        if (!lab || !lab.mineralType) return false;
        if (this.standingHeldResource(lab) === lab.mineralType) {
            // A claim that wants a different compound still empties the lab.
            return !(mem && mem.neededBoost && mem.neededBoost !== lab.mineralType);
        }
        if (!this.boostClaimWants(lab.mineralType)) return false;
        if (mem && mem.neededBoost && mem.neededBoost !== lab.mineralType) return false;
        return true;
    }

    // Standing slot stock in a boost-only room is inventory, not a leftover.
    // Without this the lab-empty step drains a loaded slot lab (no claim, no
    // producingBoost) to storage and the standing fill hauls it straight back.
    // One slot walk per room per tick; cook rooms get an empty map.
    standingHeldResource(lab) {
        const room = this.room;
        if (!room || !lab) return null;
        if (room._standingHeldTick !== Game.time || !room._standingHeld) {
            const held = Object.create(null);
            try {
                const api = require('module.labRole');
                if (api && api.labRoleOf(room) === 'boost') {
                    const rows = api.standingAssignment(room);
                    for (let i = 0; i < rows.length; i++) {
                        const row = rows[i];
                        if (row.lab && row.resource && row.lab.mineralType === row.resource) {
                            held[row.lab.id] = row.resource;
                        }
                    }
                }
            } catch (e) { /* role optional */ }
            room._standingHeldTick = Game.time;
            room._standingHeld = held;
        }
        return room._standingHeld[lab.id] || null;
    }

    hubLabNeedsFill(lab, resource, target = LAB_HUB_INPUT_TARGET) {
        if (!lab || !resource || !this.labCanAcceptResource(lab, resource)) return false;
        const used = lab.store.getUsedCapacity(resource) || 0;
        const structMem = this.room && this.room.memory && this.room.memory._structureMemory;
        const mem = (structMem && structMem[lab.id]) || lab.memory;
        let goal = target;
        if (mem && mem.spinCap > 0 && mem.spinCap < goal) goal = mem.spinCap;
        return used < goal;
    }

    // Minerals dropped next to a lab (unboost). Storage, or the terminal
    // when storage is the one that is full.
    findLabRefundDrop(storeTarget) {
        if (!storeTarget || !storeTarget.id) return null;
        const drops = this.room.droppedResources;
        if (!drops || !drops.length) return null;
        const labs = this.room.labs;
        if (!labs || !labs.length) return null;
        const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
        const rows = [];
        for (let i = 0; i < drops.length; i++) {
            const drop = drops[i];
            if (!drop || !(drop.amount > 0)) continue;
            let near = false;
            if (drop.pos && drop.pos.getRangeTo) {
                for (let j = 0; j < labs.length; j++) {
                    if (labs[j] && drop.pos.getRangeTo(labs[j]) <= 1) {
                        near = true;
                        break;
                    }
                }
            }
            rows.push({
                id: drop.id,
                resource: drop.resourceType === energy ? 'energy' : drop.resourceType,
                amount: drop.amount,
                nearLab: near,
            });
        }
        return require('module.reactionPlan').refundDropTask(rows, storeTarget.id);
    }

    // Pick the structure that actually holds a useful amount, not the first
    // with a leftover nibble (storage:3 vs terminal:50k).
    pickBestSupplier(resource, extraSources = []) {
        const dead = this.creep && this.creep.memory && this.creep.memory._deadSupply;
        const avoid = dead && dead.until > Game.time ? dead.id : null;
        const gather = (skipAvoided) => {
            const seen = new Set();
            const out = [];
            const consider = (s) => {
                if (!s || !s.id || seen.has(s.id) || !s.store) return;
                if ((s.store[resource] || 0) <= 0) return;
                if (skipAvoided && avoid && s.id === avoid) return;
                seen.add(s.id);
                out.push(s);
            };
            consider(this.room.storage);
            consider(this.room.terminal);
            for (let i = 0; i < extraSources.length; i++) consider(extraSources[i]);
            return out;
        };
        // A supplier this tech just failed to reach is last choice, not no choice.
        let candidates = gather(true);
        if (!candidates.length) candidates = gather(false);
        if (!candidates.length) return null;
        let best = candidates[0];
        let bestAmt = best.store[resource] || 0;
        for (let i = 1; i < candidates.length; i++) {
            const amt = candidates[i].store[resource] || 0;
            if (amt > bestAmt) {
                best = candidates[i];
                bestAmt = amt;
            }
        }
        return best;
    }

    getIdleLabSources(resource, excludeId) {
        const labStructMem = this.room.memory._structureMemory;
        const extras = [];
        const labs = this.room.labs;
        for (let i = 0; i < labs.length; i++) {
            const s = labs[i];
            if (s.id === excludeId) continue;
            const mem = labStructMem && labStructMem[s.id];
            if (mem && mem.neededBoost) continue;
            // A reagent lab that is holding the reserved boost is the
            // source. Leaving it for the cook dumped the mineral to storage.
            if (mem && mem.itemNeeded === resource && !this.boostClaimWants(resource)) continue;
            extras.push(s);
        }
        const containers = this.room.containers;
        if (containers && containers.length) {
            for (let i = 0; i < containers.length; i++) extras.push(containers[i]);
        }
        const factory = this.room.factory;
        if (factory && factory.store && factory.store[resource] > 0) {
            const producing = factory.memory && factory.memory.producing;
            const commodity = producing && COMMODITIES[producing];
            if (!commodity || !commodity.components[resource]) extras.push(factory);
        }
        return extras;
    }

    outputLabNeedsEnergy(lab) {
        if (!lab) return false;
        const hubIds = this.getHubLabIds();
        if (hubIds.has(lab.id)) return false;
        const mem = this.room.memory._structureMemory && this.room.memory._structureMemory[lab.id];
        if (!mem || !mem.neededBoost) return false;
        return (lab.store[RESOURCE_ENERGY] || 0) < LAB_OUTPUT_ENERGY_REFILL
            && lab.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    }

    // One boost plan per LabTech pass. Preemption and findTask must read the
    // same decision, otherwise a claim can be swept/planned twice in a pass.
    liveBoostHaul() {
        if (this._boostHaulScope && this._liveBoostHaulSet) {
            return this._liveBoostHaul;
        }
        const labs = this.room && this.room.labs;
        const storage = this.room && this.room.storage;
        const terminal = this.room && this.room.terminal;
        const storeTarget = this.pickStoreTarget(storage, terminal);
        const labStructMem = this.room && this.room.memory && this.room.memory._structureMemory;
        const haul = this.findLiveBoostTask(labs, labStructMem, storage, terminal, storeTarget);
        if (this._boostHaulScope) {
            this._liveBoostHaul = haul;
            this._liveBoostHaulSet = true;
        }
        return haul;
    }

    // Cheap identity for the claim walk. Store amounts on the warehouse are
    // not in this string: pickBestSupplier still runs after a hit.
    liveBoostPlanFingerprint(labs) {
        let s = '';
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab) continue;
            const mem = this.claimRecord(lab);
            const mineral = lab.mineralType || '';
            const amt = (lab.store && mineral && lab.store[mineral]) || 0;
            const energy = (lab.store && lab.store[RESOURCE_ENERGY]) || 0;
            const need = (mem && mem.neededBoost) || '';
            s += lab.id + ':' + mineral + ':' + amt + ':' + energy + ':' + need + ';';
        }
        return s;
    }

    // Mineral first, then the energy that boostCreep spends (20 per part).
    // The claim module picks the lab. Storage, the terminal, and a hub that
    // already holds the mineral are suppliers.
    findLiveBoostTask(labs, labStructMem, storage, terminal, storeTarget) {
        if (!labs || !labs.length) return null;
        const room = this.room;
        const fp = this.liveBoostPlanFingerprint(labs);
        let haul;
        if (room && room._boostPlanHaulTick === Game.time && room._boostPlanHaulFp === fp) {
            haul = room._boostPlanHaul;
        } else {
            haul = boostClaim.planHaul(labs, room && room.name);
            if (room) {
                room._boostPlanHaul = haul;
                room._boostPlanHaulTick = Game.time;
                room._boostPlanHaulFp = fp;
            }
        }
        if (haul.empty && storeTarget) {
            return {
                withdrawTarget: haul.empty.id,
                deliveryTarget: storeTarget.id,
                resource: haul.empty.resource,
                amount: haul.empty.amount,
            };
        }
        if (haul.mineral) {
            const boost = haul.mineral.resource;
            const supplier = this.pickBestSupplier(boost, this.getIdleLabSources(boost, haul.mineral.id));
            if (supplier) {
                const lab = Game.getObjectById ? Game.getObjectById(haul.mineral.id) : null;
                const dest = lab || labs.find(s => s && s.id === haul.mineral.id);
                const slot = dest ? boostClaim.mineralFree(dest, boost) : haul.mineral.amount;
                const amount = Math.min(haul.mineral.amount, supplier.store[boost] || 0, slot);
                if (amount > 0) {
                    return {
                        withdrawTarget: supplier.id,
                        deliveryTarget: haul.mineral.id,
                        resource: boost,
                        amount: amount,
                    };
                }
            }
        }
        if (!haul.energy) return null;
        const energy = this.pickBestSupplier(RESOURCE_ENERGY);
        if (!energy || !(haul.energy.amount > 0)) return null;
        const amount = Math.min(haul.energy.amount, energy.store[RESOURCE_ENERGY] || 0);
        if (!(amount > 0)) return null;
        return {
            withdrawTarget: energy.id,
            deliveryTarget: haul.energy.id,
            resource: RESOURCE_ENERGY,
            amount: amount,
        };
    }

    boostEnergyTarget(lab, mem) {
        return boostClaim.energyNeed(lab, mem);
    }

    hubNeedsLabFeed(resource) {
        const hubIds = this.getHubLabIds();
        const labStructMem = this.room.memory._structureMemory;
        for (const lab of this.room.labs) {
            if (!hubIds.has(lab.id)) continue;
            const mem = labStructMem && labStructMem[lab.id];
            if (mem && mem.itemNeeded === resource && this.hubLabNeedsFill(lab, resource)) {
                return true;
            }
        }
        return false;
    }

    blocksLabProductionBalance(resource, withdrawTarget) {
        const producingBoost = this.room.memory.producingBoost;
        if (!producingBoost || !withdrawTarget) return false;
        const components = BOOST_COMPONENTS[producingBoost];
        if (!components) return false;
        const protectedRes = components.includes(resource) || resource === producingBoost;
        if (!protectedRes || !this.hubNeedsLabFeed(resource)) return false;
        return withdrawTarget.structureType === STRUCTURE_STORAGE
            || withdrawTarget.structureType === STRUCTURE_TERMINAL;
    }

    isLabOutputClogged(lab, producingBoost, hubIds, mem) {
        if (!lab.mineralType || hubIds.has(lab.id)) return false;
        if (mem && (mem.itemNeeded || mem.neededBoost)) return false;
        if (lab.mineralType !== producingBoost) return false;
        const amount = lab.store[producingBoost] || 0;
        if (!amount) return false;
        return amount >= LAB_OUTPUT_DRAIN_MIN
            || lab.store.getFreeCapacity(producingBoost) < LAB_REACTION_MINERAL;
    }

    isLabOutputBlocked(lab, producingBoost, hubIds, mem) {
        if (!lab.mineralType || hubIds.has(lab.id)) return false;
        if (mem && (mem.itemNeeded || mem.neededBoost)) return false;
        if (lab.mineralType !== producingBoost) return false;
        return lab.store.getFreeCapacity(producingBoost) < LAB_REACTION_MINERAL;
    }

    emptyLabTask(lab, storeTarget) {
        if (!lab || !storeTarget || !lab.mineralType) return null;
        const amount = lab.store[lab.mineralType];
        if (!(amount > 0)) return null;
        return {
            withdrawTarget: lab.id,
            deliveryTarget: storeTarget.id,
            resource: lab.mineralType,
            amount
        };
    }

    // A lab assigned to a boost a live creep still needs, holding a foreign
    // mineral. Emptied before any unrelated wrong-mineral cleanup. The live
    // check is the per-tick cached boostClaimWants, so this adds no scan.
    findClaimLabWrongMineral(labs, labStructMem, storeTarget) {
        if (!storeTarget || !labs) return null;
        for (const lab of labs) {
            if (!lab || !lab.mineralType) continue;
            const mem = labStructMem && labStructMem[lab.id];
            if (!mem || !mem.neededBoost || mem.neededBoost === lab.mineralType) continue;
            if (!this.boostClaimWants(mem.neededBoost)) continue;
            const task = this.emptyLabTask(lab, storeTarget);
            if (task) return task;
        }
        return null;
    }

    findLabWrongMineralTask(labs, labStructMem, storeTarget, producingBoost, hubIds) {
        if (!storeTarget) return null;
        const claimEmpty = this.findClaimLabWrongMineral(labs, labStructMem, storeTarget);
        if (claimEmpty) return claimEmpty;
        for (const lab of labs) {
            if (!hubIds.has(lab.id) || !lab.mineralType) continue;
            const mem = labStructMem && labStructMem[lab.id];
            if (this.holdBoostMineral(lab, mem)) continue;
            const itemNeeded = mem && mem.itemNeeded;
            if (itemNeeded && lab.mineralType !== itemNeeded) {
                return this.emptyLabTask(lab, storeTarget);
            }
            // Reagent pair moved. The old hub still holds inputs and cannot
            // run as an output until those minerals are back in storage.
            if (!itemNeeded && !(mem && mem.neededBoost) && producingBoost
                && lab.mineralType !== producingBoost) {
                return this.emptyLabTask(lab, storeTarget);
            }
        }
        for (const lab of labs) {
            if (hubIds.has(lab.id) || !lab.mineralType) continue;
            const mem = labStructMem && labStructMem[lab.id];
            if (this.holdBoostMineral(lab, mem)) continue;
            if (mem && mem.neededBoost) continue;
            if (mem && mem.itemNeeded) {
                if (lab.mineralType !== mem.itemNeeded) return this.emptyLabTask(lab, storeTarget);
                continue;
            }
            if (producingBoost && lab.mineralType !== producingBoost) {
                return this.emptyLabTask(lab, storeTarget);
            }
        }
        return null;
    }

    findLabOutputBlockedTask(labs, labStructMem, storeTarget, producingBoost, hubIds) {
        if (!storeTarget || !producingBoost) return null;
        let best = null;
        let bestFree = Infinity;
        for (const lab of labs) {
            const mem = labStructMem && labStructMem[lab.id];
            if (!this.isLabOutputBlocked(lab, producingBoost, hubIds, mem)) continue;
            const free = lab.store.getFreeCapacity(producingBoost);
            if (free < bestFree) {
                best = lab;
                bestFree = free;
            }
        }
        return this.emptyLabTask(best, storeTarget);
    }

    findLabOutputClogTask(labs, labStructMem, storeTarget) {
        const producingBoost = this.room.memory.producingBoost;
        const hubIds = this.getHubLabIds();
        let best = null;
        let bestFree = Infinity;
        let bestAmt = 0;
        for (const lab of labs) {
            const mem = labStructMem && labStructMem[lab.id];
            if (!this.isLabOutputClogged(lab, producingBoost, hubIds, mem)) continue;
            const free = lab.store.getFreeCapacity(producingBoost);
            const amt = lab.store[producingBoost] || 0;
            if (free < bestFree || (free === bestFree && amt > bestAmt)) {
                best = lab;
                bestFree = free;
                bestAmt = amt;
            }
        }
        if (!best) return null;
        return {
            withdrawTarget: best.id,
            deliveryTarget: storeTarget.id,
            resource: producingBoost,
            amount: best.store[producingBoost]
        };
    }

    getHubLabIds() {
        if (this._hubLabIds) return this._hubLabIds;
        this._hubLabIds = (typeof hubLabIdSet === 'function') ? hubLabIdSet(this.room) : new Set();
        return this._hubLabIds;
    }

    findStandingFillTask(labs, labStructMem, storage, terminal) {
        let api;
        try {
            api = require('module.labRole');
        } catch (e) {
            return null;
        }
        if (!api || api.labRoleOf(this.room) !== 'boost') return null;
        const rows = api.standingAssignment(this.room);
        if (!rows || !rows.length) return null;
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const lab = row.lab;
            const res = row.resource;
            if (!lab || !res) continue;
            const mem = (labStructMem && labStructMem[lab.id]) || lab.memory;
            if (mem && mem.neededBoost) continue;
            if (lab.mineralType && lab.mineralType !== res) continue;
            const have = (lab.store && (lab.store.getUsedCapacity ? lab.store.getUsedCapacity(res) : lab.store[res])) || 0;
            const target = api.slotLoadTarget(this.room, res);
            if (!(have < target)) continue;
            const supplier = this.pickBestSupplier(res);
            if (!supplier) continue;
            const amount = Math.min(target - have, supplier.store[res] || 0);
            if (!(amount > 0)) continue;
            return {
                withdrawTarget: supplier.id,
                deliveryTarget: lab.id,
                resource: res,
                amount: amount,
            };
        }
        return null;
    }

    findLabProductionTask(labs, labStructMem, storage, terminal) {
        const producingBoost = this.room.memory.producingBoost;
        const components = BOOST_COMPONENTS[producingBoost];
        if (!components) return null;

        const hubIds = this.getHubLabIds();
        const storeTarget = this.pickStoreTarget(storage, terminal);
        const wrongMineral = this.findLabWrongMineralTask(labs, labStructMem, storeTarget, producingBoost, hubIds);
        if (wrongMineral) return wrongMineral;

        const canAccept = this.hasAcceptingOutputLab(labs, labStructMem, producingBoost, hubIds);
        if (!canAccept) {
            const jammed = this.findLabOutputBlockedTask(labs, labStructMem, storeTarget, producingBoost, hubIds);
            if (jammed) return jammed;
        }

        const hubNeed = labs.filter(s => {
            const mem = labStructMem && labStructMem[s.id];
            if (!mem || !mem.itemNeeded || mem.neededBoost || mem.unboost) return false;
            if (!components.includes(mem.itemNeeded)) return false;
            return this.hubLabNeedsFill(s, mem.itemNeeded);
        });
        const hubUrgent = hubNeed.filter(s =>
            this.hubLabNeedsFill(s, labStructMem[s.id].itemNeeded, LAB_HUB_INPUT_LOW));
        const hubFill = this.makeHubFillTask(labStructMem, hubUrgent.length ? hubUrgent : null);
        if (hubFill) return hubFill;

        const blocked = this.findLabOutputBlockedTask(labs, labStructMem, storeTarget, producingBoost, hubIds);
        if (blocked) return blocked;

        return this.makeHubFillTask(labStructMem, hubNeed);
    }

    hasAcceptingOutputLab(labs, labStructMem, producingBoost, hubIds) {
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            const mem = labStructMem && labStructMem[lab.id];
            if (mem && mem.unboost) continue;
            // The anchor stays a reagent only while it still wants an input.
            // After a pair swap it is an output and has to count.
            if (hubIds.has(lab.id) && mem && mem.itemNeeded) continue;
            if (mem && (mem.itemNeeded || mem.neededBoost || mem.paused)) continue;
            if (lab.mineralType && producingBoost && lab.mineralType !== producingBoost) continue;
            if (lab.mineralType === producingBoost
                && lab.store.getFreeCapacity(producingBoost) < LAB_REACTION_MINERAL) continue;
            return true;
        }
        return false;
    }


    makeHubFillTask(labStructMem, hubNeed) {
        if (!hubNeed || !hubNeed.length) return null;
        const target = _.min(hubNeed, s => s.store.getUsedCapacity(labStructMem[s.id].itemNeeded));
        if (!target || !target.id) return null;
        const resourceNeeded = labStructMem[target.id].itemNeeded;
        const supplier = this.pickBestSupplier(resourceNeeded, this.getIdleLabSources(resourceNeeded, target.id));
        if (!supplier) return null;
        const mem = labStructMem[target.id];
        const cap = target.store.getCapacity(resourceNeeded);
        let goal = cap;
        if (mem && mem.spinCap > 0) goal = mem.spinCap;
        const have = target.store.getUsedCapacity(resourceNeeded) || 0;
        const amount = Math.max(0, goal - have);
        if (!(amount > 0)) return null;
        return {
            withdrawTarget: supplier.id,
            deliveryTarget: target.id,
            resource: resourceNeeded,
            amount: amount
        };
    }

    shouldFeedFactoryBatteries(factory) {
        return (factory.store[RESOURCE_BATTERY] || 0) < FactoryControl.FACTORY_BATTERY_MAX;
    }

    findFactoryBatterySupply(factory, storage, terminal) {
        if (!this.shouldFeedFactoryBatteries(factory)) return null;
        const batchCost = FactoryControl.batteryBatchCost();
        // Storage is the primary battery stockpile; terminal is the export reserve.
        const supplier = (storage && storage.store[RESOURCE_BATTERY] >= batchCost) ? storage
            : (terminal && terminal.store[RESOURCE_BATTERY] >= batchCost) ? terminal
                : null;
        if (!supplier) return null;
        const amount = this.getFactorySupplyAmount(factory, RESOURCE_BATTERY, supplier);
        if (amount < batchCost) return null;
        return {
            withdrawTarget: supplier.id,
            deliveryTarget: factory.id,
            resource: RESOURCE_BATTERY,
            amount
        };
    }

    findFactoryPackEnergyTask(factory, storage, terminal) {
        if (!factory) return null;
        const packCost = FactoryControl.batteryPackCost();
        const outputRoom = COMMODITIES[RESOURCE_BATTERY]?.amount || 50;
        if (factory.store.getFreeCapacity() < packCost + outputRoom) {
            const contents = Object.keys(factory.store);
            for (let i = 0; i < contents.length; i++) {
                const res = contents[i];
                if (res === RESOURCE_ENERGY || !(factory.store[res] > 0)) continue;
                const dumpTarget = this.pickFactoryClogTarget(res, storage, terminal);
                if (dumpTarget) {
                    return {withdrawTarget: factory.id, deliveryTarget: dumpTarget.id, resource: res};
                }
            }
        }
        const supplier = [storage, terminal].find(s => s && (s.store[RESOURCE_ENERGY] || 0) > 0);
        if (!supplier) return null;
        const amount = this.getFactorySupplyAmount(factory, RESOURCE_ENERGY, supplier);
        if (amount <= 0) return null;
        return {
            withdrawTarget: supplier.id,
            deliveryTarget: factory.id,
            resource: RESOURCE_ENERGY,
            amount
        };
    }

    getFactorySupplyAmount(factory, resource, supplier) {
        const creepFree = this.creep.store.getFreeCapacity(resource) || this.creep.store.getFreeCapacity();
        const available = supplier.store[resource] || 0;
        if (!creepFree || !available) return 0;

        if (resource === RESOURCE_BATTERY && (factory.memory.producing === RESOURCE_ENERGY
            || FactoryControl.shouldContinueBatteryUnpack(this.room))) {
            const batchCost = FactoryControl.batteryBatchCost();
            const outputRoom = COMMODITIES[RESOURCE_ENERGY]?.amount || 600;
            const loadCap = Math.min(
                factory.store.getFreeCapacity(RESOURCE_BATTERY),
                factory.store.getFreeCapacity() - outputRoom
            );
            if (loadCap < batchCost) return 0;
            return Math.min(creepFree, available, loadCap);
        }

        const packingEnergy = factory.memory.producing === RESOURCE_BATTERY
            || (!factory.memory.producing
                && FactoryControl.shouldPackBatteries(this.room)
                && !FactoryControl.shouldContinueBatteryUnpack(this.room));
        if (resource === RESOURCE_ENERGY && packingEnergy) {
            const outputRoom = COMMODITIES[RESOURCE_BATTERY]?.amount || 50;
            const loadCap = Math.min(
                factory.store.getFreeCapacity(RESOURCE_ENERGY),
                factory.store.getFreeCapacity() - outputRoom
            );
            if (loadCap < FactoryControl.batteryPackCost()) return 0;
            const commodity = COMMODITIES[RESOURCE_BATTERY];
            const required = commodity?.components[RESOURCE_ENERGY] || 600;
            const inFactory = factory.store[RESOURCE_ENERGY] || 0;
            const target = required * 10;
            if (inFactory >= target) return 0;
            return Math.min(target - inFactory, available, creepFree, loadCap);
        }

        const commodity = factory.memory.producing && COMMODITIES[factory.memory.producing];
        const required = commodity?.components[resource];
        if (!required) return 0;
        const inFactory = factory.store[resource] || 0;
        const target = required * 10;
        if (inFactory >= target) return 0;
        let amount = Math.min(target - inFactory, available, creepFree, factory.store.getFreeCapacity());
        const compressed = compressedSet();
        if (compressed && compressed.has(factory.memory.producing)
            && resource !== RESOURCE_ENERGY && resource !== RESOURCE_BATTERY) {
            amount = Math.min(amount, FactoryControl.compressionWarehouseSpare(this.room, resource));
        }
        return amount;
    }

    getKeepAmount(resource) {
        return getRoomKeepAmount(this.room, resource);
    }

    getSellOrderTerminalTarget(resource) {
        if (!resource) return 0;
        return roomSellTargets(this.room.name)[resource] || 0;
    }

    getTerminalExportSlice(resource) {
        if (!resource || resource === RESOURCE_ENERGY) return 0;
        const keep = this.getKeepAmount(resource);
        if (resource === RESOURCE_BATTERY) return Math.max(keep, BATTERY_TERMINAL_SOFT_CAP);
        // Bulk power keep stays in storage. The terminal only stages a send/feed slice.
        if (resource === RESOURCE_POWER) {
            if (keep) return Math.min(keep, TERMINAL_EXPORT_CEILING);
            return TERMINAL_EXPORT_CEILING;
        }
        const warehouse = isCoreRoom(this.room);
        const compressed = compressedSet();
        if (compressed && compressed.has(resource) && !warehouse) return TERMINAL_EXPORT_CEILING;
        if (keep) return Math.min(keep, TERMINAL_EXPORT_CEILING);
        return warehouse ? TERMINAL_EXPORT_CEILING : IDLE_TERMINAL_SLICE;
    }

    getTerminalRetainFloor(resource) {
        if (!this._retainFloor) this._retainFloor = Object.create(null);
        const cached = this._retainFloor[resource];
        if (cached !== undefined) return cached;
        const sell = this.getSellOrderTerminalTarget(resource);
        const localOp = getOperationalProtectAmount(this.room, resource);
        const slice = this.getTerminalExportSlice(resource);
        const floor = Math.max(slice, localOp || 0, sell, this.allyTerminalWant(resource));
        this._retainFloor[resource] = floor;
        return floor;
    }

    /**
     * Extra terminal stock for an open ally request, only from warehouse spare
     * above keep/labs. Planner still refuses the send if the empire is short.
     */
    allyTerminalWant(resource) {
        const opsRes = typeof RESOURCE_OPS !== 'undefined' ? RESOURCE_OPS : 'ops';
        if (!resource || resource === RESOURCE_ENERGY || resource === opsRes) return 0;
        if (!this._allyWant) this._allyWant = Object.create(null);
        const cached = this._allyWant[resource];
        if (cached !== undefined) return cached;

        const need = allyNeedAmount(resource);
        if (need < BALANCE_MIN_TRANSFER || (this.room.memory && this.room.memory.dangerousAttack)) {
            this._allyWant[resource] = 0;
            return 0;
        }

        if (resource === RESOURCE_BATTERY) {
            if (!shouldStageAllyEnergy(this.room, RESOURCE_BATTERY)) {
                this._allyWant[resource] = 0;
                return 0;
            }
            const factoryNeed = FactoryControl.factoryBatteryInboundNeed(this.room) || 0;
            const protect = Math.max(
                this.getKeepAmount(resource) || 0,
                factoryNeed,
                FactoryControl.BATTERY_FEED_STOCK || 0
            );
            const spare = warehouseAmount(this.room, resource) - protect;
            const want = spare < BALANCE_MIN_TRANSFER ? 0 : Math.min(need, TERMINAL_EXPORT_CEILING, spare);
            this._allyWant[resource] = want;
            return want;
        }

        const protect = getPressureProtectAmount(this.room, resource);
        if (!isFinite(protect)) {
            this._allyWant[resource] = 0;
            return 0;
        }
        const spare = warehouseAmount(this.room, resource) - protect;
        if (spare < BALANCE_MIN_TRANSFER) {
            this._allyWant[resource] = 0;
            return 0;
        }
        const ledger = require('termState').ledger;
        if (ledger) {
            const {canEmpireSell} = require('termNetwork');
            if (!canEmpireSell(resource, ledger)) {
                this._allyWant[resource] = 0;
                return 0;
            }
        }
        const want = Math.min(need, TERMINAL_EXPORT_CEILING, spare);
        this._allyWant[resource] = want;
        return want;
    }

    getStructureCapacity(structure) {
        if (!structure) return 0;
        if (structure.structureType === STRUCTURE_TERMINAL) return TERMINAL_CAPACITY;
        if (structure.structureType === STRUCTURE_STORAGE) return STORAGE_CAPACITY;
        return structure.store.getCapacity();
    }

    getHeadroom(structure) {
        if (!structure) return 0;
        if (structure.structureType === STRUCTURE_TERMINAL) return TERMINAL_HEADROOM;
        if (structure.structureType === STRUCTURE_STORAGE) return STORAGE_HEADROOM;
        return 0;
    }

    usableFree(structure, resource) {
        if (!structure || !structure.store) return 0;
        const free = resource ? structure.store.getFreeCapacity(resource) : structure.store.getFreeCapacity();
        return Math.max(0, free - this.getHeadroom(structure));
    }

    isStructureNearFull(structure) {
        if (!structure) return false;
        const headroom = this.getHeadroom(structure);
        if (!headroom) {
            const cap = this.getStructureCapacity(structure);
            return cap > 0 && structure.store.getFreeCapacity() < BALANCE_MIN_TRANSFER;
        }
        return structure.store.getFreeCapacity() <= headroom;
    }

    needsBalanceSpace(storage, terminal) {
        return this.isStructureNearFull(storage) || this.isStructureNearFull(terminal);
    }

    findThoriumHaulTask(storage, terminal) {
        if (!(typeof IS_SEASON !== 'undefined' && IS_SEASON)) return null;
        const t = typeof RESOURCE_THORIUM !== 'undefined' ? RESOURCE_THORIUM : 'T';
        const dest = (terminal && terminal.store.getFreeCapacity(t) > 0) ? terminal
            : (storage && storage.store.getFreeCapacity(t) > 0) ? storage
                : null;
        if (!dest) return null;

        const drops = this.room.droppedResources || [];
        for (let i = 0; i < drops.length; i++) {
            if (drops[i].resourceType === t && drops[i].amount > 0) {
                return {withdrawTarget: drops[i].id, deliveryTarget: dest.id, resource: t};
            }
        }
        const tombs = this.room.tombstones || [];
        for (let i = 0; i < tombs.length; i++) {
            const amt = tombs[i].store && tombs[i].store[t];
            if (amt > 0) {
                return {withdrawTarget: tombs[i].id, deliveryTarget: dest.id, resource: t, amount: amt};
            }
        }
        const containers = this.room.containers || [];
        let best = null;
        let bestAmt = 0;
        for (let i = 0; i < containers.length; i++) {
            const c = containers[i];
            const amt = (c.store && c.store[t]) || 0;
            if (!amt) continue;
            const full = !c.store.getFreeCapacity();
            if (amt < 50 && !full) continue;
            if (amt > bestAmt) {
                best = c;
                bestAmt = amt;
            }
        }
        if (!best) return null;
        return {withdrawTarget: best.id, deliveryTarget: dest.id, resource: t, amount: bestAmt};
    }

    moveToTaskTarget(target, resource) {
        const t = typeof RESOURCE_THORIUM !== 'undefined' ? RESOURCE_THORIUM : 'T';
        const offRoad = resource === t || ((this.creep.store[t] || 0) > 0);
        this.creep.shibMove(target, offRoad ? {offRoad: true} : undefined);
    }

    // After a boost fill, step off the stand so the waiting body can boost.
    // Idling adjacent is what parked four squad bodies around the labs.
    leaveBoostStand(lab) {
        if (!lab || !this.creep || !this.creep.pos || !lab.pos) return false;
        if (lab.structureType !== STRUCTURE_LAB) return false;
        if (this.creep.pos.getRangeTo(lab) > 1) return false;
        const mem = (lab.room && lab.room.memory && lab.room.memory._structureMemory
            && lab.room.memory._structureMemory[lab.id]) || lab.memory;
        if (!(mem && mem.neededBoost)) return false;
        const shape = require('siegeSquad');
        const pad = shape.labPad(
            {x: lab.pos.x, y: lab.pos.y},
            {x: this.creep.pos.x, y: this.creep.pos.y}
        );
        if (!pad) return false;
        const roomName = lab.pos.roomName || (this.creep.pos && this.creep.pos.roomName);
        this.creep.shibMove(new RoomPosition(pad.x, pad.y, roomName), {range: 0});
        return true;
    }

    pickStoreTarget(storage, terminal) {
        const sFree = storage ? storage.store.getFreeCapacity() : 0;
        const tFree = terminal ? terminal.store.getFreeCapacity() : 0;
        if (storage && sFree > STORAGE_HEADROOM) return storage;
        if (terminal && tFree > TERMINAL_HEADROOM) return terminal;
        if (storage && sFree >= tFree && sFree >= BALANCE_MIN_TRANSFER) return storage;
        if (terminal && tFree >= BALANCE_MIN_TRANSFER) return terminal;
        return null;
    }

    getStorageRetainTarget(resource) {
        const keep = this.getKeepAmount(resource);
        const feedTarget = this.getStorageFeedTarget(resource);
        const warehouse = Math.max(0, keep - this.getTerminalExportSlice(resource));
        return Math.max(warehouse, feedTarget);
    }

    getTerminalDrainSurplus(terminal, resource, emergency = false) {
        const amount = terminal.store[resource] || 0;
        if (!amount) return 0;
        if (emergency) {
            const sell = this.getSellOrderTerminalTarget(resource);
            const op = getOperationalProtectAmount(this.room, resource) || 0;
            return Math.max(0, amount - Math.max(op, sell));
        }
        return this.getTerminalSurplus(terminal, resource);
    }

    getTerminalSurplus(structure, resource) {
        const sellTarget = this.getSellOrderTerminalTarget(resource);
        if (sellTarget) {
            return Math.max(0, (structure.store[resource] || 0) - sellTarget);
        }
        const floor = this.getTerminalRetainFloor(resource);
        if (!floor) {
            // No local keep — storage is the bulk target, but leave a small
            // terminal slice so hub/ally export can pull idle stock.
            return Math.max(0, (structure.store[resource] || 0) - TERMINAL_EXPORT_CEILING);
        }
        return (structure.store[resource] || 0) - floor;
    }

    getTerminalShortfall(structure, resource) {
        const sellTarget = this.getSellOrderTerminalTarget(resource);
        if (sellTarget) return 0;
        const floor = this.getTerminalRetainFloor(resource);
        if (!floor) return 0;
        return floor - BALANCE_KEEP_HYSTERESIS - (structure.store[resource] || 0);
    }

    /** Single terminal high-water for a mineral/boost. Drain and fill must share this. */
    getTerminalStockTarget(resource) {
        if (resource === RESOURCE_ENERGY) return terminalEnergyTarget();
        if (resource === RESOURCE_BATTERY) return this.getTerminalBatteryTarget();
        return this.getTerminalRetainFloor(resource) || IDLE_TERMINAL_SLICE;
    }

    findNetworkBoostExport(storage, terminal) {
        if (!storage || !terminal) return null;
        if (this.isStructureNearFull(terminal)) return null;
        const terminalFree = this.usableFree(terminal);
        if (terminalFree < BALANCE_MIN_TRANSFER) return null;
        if (typeof ALL_BOOSTS === 'undefined' || !ALL_BOOSTS.length) return null;
        if (!MY_ROOMS || MY_ROOMS.length < 2) return null;

        const remoteNeed = empireRemoteNeed(this.room.name);
        let best = null;
        let bestWant = 0;
        for (const resource in remoteNeed) {
            const need = remoteNeed[resource];
            if (need < BALANCE_MIN_TRANSFER) continue;
            const inStorage = storage.store[resource] || 0;
            if (inStorage < BALANCE_MIN_TRANSFER) continue;
            // Launch combat T3 stays at the working-stock floor (or the live
            // boost reservation). A fresh hold drops that floor so the fast
            // lane can stage the rest. The combat-buffer hub does the same
            // for a staging or launch shortfall, down to its defense reserve,
            // even while its keep is the global setpoint. Other boosts still
            // use operational need.
            let protect = getOperationalProtectAmount(this.room, resource) || 0;
            if (isCombatT3Boost(resource) && isLaunchRoom(this.room)) {
                protect = combatExportFloor(this.room, resource);
            } else if (isCombatT3Boost(resource) && isCombatBufferRoom(this.room)) {
                try {
                    const siege = require('siegeReserve');
                    if (siege.reservedElsewhere(this.room.name, resource)
                        || siege.remoteCombatShort(this.room.name, resource)) {
                        protect = combatDefenseReserve(this.room, resource) || 0;
                    }
                } catch (e) { /* reservation optional */
                }
            }
            const spare = warehouseAmount(this.room, resource) - protect;
            if (spare < BALANCE_MIN_TRANSFER) continue;
            const inTerminal = terminal.store[resource] || 0;
            if (inTerminal >= need) continue;
            const cap = Math.min(this.getTerminalStockTarget(resource), TERMINAL_EXPORT_CEILING);
            if (inTerminal >= cap) continue;
            const want = Math.min(
                need - inTerminal,
                spare,
                inStorage,
                cap - inTerminal,
                terminalFree
            );
            if (want > bestWant) {
                bestWant = want;
                best = resource;
            }
        }
        if (!best || bestWant < BALANCE_MIN_TRANSFER) return null;
        return this.makeBalanceTask(storage, terminal, best, Math.min(bestWant, 5000));
    }

    findAllyExportToTerminal(storage, terminal) {
        if (!storage || !terminal) return null;
        if (this.isStructureNearFull(terminal) && !this.isStructureNearFull(storage)) return null;
        const storageCongested = this.isStructureNearFull(storage);
        const terminalFree = storageCongested
            ? terminal.store.getFreeCapacity()
            : this.usableFree(terminal);
        if (terminalFree < BALANCE_MIN_TRANSFER) return null;

        let best = null;
        let bestWant = 0;
        for (const resource in storage.store) {
            if (resource === RESOURCE_ENERGY) continue;
            const inStorage = storage.store[resource] || 0;
            if (inStorage < BALANCE_MIN_TRANSFER) continue;
            const wantFloor = this.allyTerminalWant(resource);
            if (wantFloor < BALANCE_MIN_TRANSFER) continue;
            const inTerminal = terminal.store[resource] || 0;
            if (inTerminal >= wantFloor) continue;
            const want = Math.min(wantFloor - inTerminal, inStorage, 5000, terminalFree);
            if (want > bestWant) {
                bestWant = want;
                best = resource;
            }
        }
        if (best && bestWant >= BALANCE_MIN_TRANSFER) {
            return this.makeBalanceTask(storage, terminal, best, bestWant,
                storageCongested ? {allowCongestedTerminal: true} : undefined);
        }
        return this.findAllyEnergyExport(storage, terminal);
    }

    findAllyEnergyExport(storage, terminal) {
        if (!shouldStageAllyEnergy(this.room, RESOURCE_ENERGY)) return null;
        if (this.isStructureNearFull(terminal) && !this.isStructureNearFull(storage)) return null;
        const terminalEnergy = terminal.store[RESOURCE_ENERGY] || 0;
        const energyTarget = terminalEnergyTarget();
        if (terminalEnergy >= energyTarget - BALANCE_MIN_TRANSFER) return null;
        const storageEnergy = storage.store[RESOURCE_ENERGY] || 0;
        if (storageEnergy <= STORAGE_ENERGY_RESERVE + ALLY_ENERGY_SEND_MIN) return null;
        const amount = Math.min(
            energyTarget - terminalEnergy,
            storageEnergy - STORAGE_ENERGY_RESERVE,
            ENERGY_TRANSFER_MAX,
            terminal.store.getFreeCapacity(RESOURCE_ENERGY)
        );
        if (amount < BALANCE_MIN_TRANSFER) return null;
        return this.makeBalanceTask(storage, terminal, RESOURCE_ENERGY, amount,
            this.isStructureNearFull(storage) ? {allowCongestedTerminal: true} : undefined);
    }

    getTerminalBatteryTarget() {
        return Math.max(this.getKeepAmount(RESOURCE_BATTERY), BATTERY_TERMINAL_SOFT_CAP,
            this.allyTerminalWant(RESOURCE_BATTERY));
    }

    getStorageBatteryFloor() {
        return Math.max(FactoryControl.BATTERY_FEED_STOCK, this.getStorageFeedTarget(RESOURCE_BATTERY) || 0);
    }

    pickFactoryClogTarget(resource, storage, terminal) {
        const preferred = this.pickStoreTarget(storage, terminal);
        if (preferred) return preferred;
        if (resource !== RESOURCE_BATTERY) return storage || terminal;
        const terminalBats = terminal?.store[RESOURCE_BATTERY] || 0;
        const cap = Math.max(this.getKeepAmount(RESOURCE_BATTERY) * 2, BATTERY_TERMINAL_SOFT_CAP);
        if (terminal && this.usableFree(terminal) > 0 && terminalBats < cap) return terminal;
        return storage || terminal;
    }

    getStorageFeedTarget(resource) {
        const factory = this.room.factory;
        if (factory && factory.memory.producing) {
            const commodity = COMMODITIES[factory.memory.producing];
            if (commodity && commodity.components[resource]) {
                let target = commodity.components[resource] * 10;
                const compressed = compressedSet();
                if (compressed && compressed.has(factory.memory.producing)
                    && resource !== RESOURCE_ENERGY && resource !== RESOURCE_BATTERY) {
                    target = Math.min(target, FactoryControl.compressionWarehouseSpare(this.room, resource));
                }
                return target;
            }
        }
        if (resource === RESOURCE_BATTERY && factory && FactoryControl.shouldContinueBatteryUnpack(this.room)) {
            return FactoryControl.BATTERY_FEED_STOCK;
        }
        if (resource === RESOURCE_ENERGY && FactoryControl.shouldContinueBatteryUnpack(this.room)) {
            return 5000;
        }
        return 0;
    }

    isStorageTerminalShuffle(withdrawTarget, deliveryTarget) {
        if (!withdrawTarget || !deliveryTarget) return false;
        const pair = [withdrawTarget.structureType, deliveryTarget.structureType];
        return (pair[0] === STRUCTURE_TERMINAL && pair[1] === STRUCTURE_STORAGE)
            || (pair[0] === STRUCTURE_STORAGE && pair[1] === STRUCTURE_TERMINAL);
    }

    getBalanceLockBag() {
        if (global.roomHeap) {
            const heap = global.roomHeap(this.room.name);
            return heap.labTechBalance || (heap.labTechBalance = {});
        }
        return this.room.memory._labTechBalance || (this.room.memory._labTechBalance = {});
    }

    isBalanceDirectionBlocked(resource, terminalToStorage) {
        const lock = this.getBalanceLockBag()[resource];
        if (!lock || lock.tick + BALANCE_DIRECTION_COOLDOWN < Game.time) return false;
        return lock.terminalToStorage !== terminalToStorage;
    }

    setBalanceDirectionLock(resource, terminalToStorage) {
        this.getBalanceLockBag()[resource] = {terminalToStorage, tick: Game.time};
    }

    makeBalanceTask(withdrawTarget, deliveryTarget, resource, amount, options = {}) {
        if (!withdrawTarget || !deliveryTarget || amount < BALANCE_MIN_TRANSFER) return null;
        if (this.blocksLabProductionBalance(resource, withdrawTarget)) return null;
        const available = withdrawTarget.store[resource] || 0;
        const rawFree = deliveryTarget.store.getFreeCapacity(resource);
        if (!available) return null;
        // Swap pickups free the destination before delivery; dest can start full.
        if (rawFree <= 0 && !options.swap) return null;
        const respectHeadroom = !options.swap && !options.allowCongestedTerminal && !options.emergency;
        const free = options.swap ? amount
            : respectHeadroom ? Math.max(0, rawFree - this.getHeadroom(deliveryTarget)) : rawFree;
        amount = Math.min(amount, available, free);
        if (amount < BALANCE_MIN_TRANSFER) return null;

        if (this.isStorageTerminalShuffle(withdrawTarget, deliveryTarget)) {
            const storage = this.room.storage;
            const terminal = this.room.terminal;
            const terminalToStorage = withdrawTarget.structureType === STRUCTURE_TERMINAL;
            const storageCongested = storage && this.isStructureNearFull(storage);
            // Storage overflow must enter the terminal for export even when the
            // terminal is already "near full". Block storage→terminal only when
            // storage still has room (terminal should drain, not take more).
            const allowIntoTerminal = options.allowCongestedTerminal || options.swap || storageCongested;
            if (!terminalToStorage && terminal && this.isStructureNearFull(terminal) && !allowIntoTerminal) {
                return null;
            }
            // Overflow/swap must not wait out the anti-churn lock or bulk cannot
            // enter the terminal for export.
            if (!allowIntoTerminal && this.isBalanceDirectionBlocked(resource, terminalToStorage)) return null;
            this.setBalanceDirectionLock(resource, terminalToStorage);
        }

        return {withdrawTarget: withdrawTarget.id, deliveryTarget: deliveryTarget.id, resource, amount};
    }

    findFactoryStorageBalance(storage, terminal) {
        const factory = this.room.factory;
        if (!factory) return null;

        if (!factory.memory.producing) return null;

        const commodity = COMMODITIES[factory.memory.producing];
        if (!commodity) return null;

        const components = Object.keys(commodity.components).sort((a, b) => {
            if (a === RESOURCE_BATTERY) return -1;
            if (b === RESOURCE_BATTERY) return 1;
            if (a === RESOURCE_ENERGY) return 1;
            if (b === RESOURCE_ENERGY) return -1;
            return 0;
        });

        for (const resource of components) {
            if (resource === RESOURCE_BATTERY) continue;
            const feedTarget = this.getStorageFeedTarget(resource) || this.getKeepAmount(resource) * 0.25;
            if (!feedTarget) continue;
            const inStorage = storage.store[resource] || 0;
            if (inStorage >= feedTarget) continue;
            if (this.isStructureNearFull(storage)) continue;
            if ((terminal.store[resource] || 0) > 0) {
                return this.makeBalanceTask(terminal, storage, resource, feedTarget - inStorage);
            }
        }
        return null;
    }

    // Terminal energy above the export target returns to storage whenever
    // storage has room. Storage headroom and the direction lock still apply.
    findTerminalEnergyDrain(storage, terminal) {
        if (!storage || !terminal) return null;
        const excess = (terminal.store[RESOURCE_ENERGY] || 0) - (typeof terminalEnergyTarget === 'function' ? terminalEnergyTarget() : TERMINAL_ENERGY_BUFFER + 20000);
        if (excess < BALANCE_MIN_TRANSFER) return null;
        if (this.isStructureNearFull(storage)) return null;
        return this.makeBalanceTask(terminal, storage, RESOURCE_ENERGY,
            Math.min(excess, ENERGY_TRANSFER_MAX));
    }

    findEnergyStorageBalance(storage, terminal) {
        const terminalEnergy = terminal.store[RESOURCE_ENERGY] || 0;
        const storageEnergy = storage.store[RESOURCE_ENERGY] || 0;
        const storageFree = storage.store.getFreeCapacity(RESOURCE_ENERGY);
        const terminalFree = terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        const energyTarget = terminalEnergyTarget();
        const energyLow = energyTarget - 10000;
        const energyHigh = energyTarget + 10000;

        // Storage is the bulk warehouse. Any terminal energy above the export target
        // pulls into storage whenever storage has room — do not leave energy stranded
        // in the terminal so pressure/network dumps fire incorrectly.
        if (storageFree >= BALANCE_MIN_TRANSFER && terminalEnergy > energyTarget) {
            const storageTight = this.usableFree(storage) < BALANCE_MIN_TRANSFER;
            if (!(storageTight && !this.isStructureNearFull(terminal))) {
                const energyOpts = storageTight ? {emergency: true} : undefined;
                return this.makeBalanceTask(terminal, storage, RESOURCE_ENERGY,
                    Math.min(terminalEnergy - energyTarget, storageFree, ENERGY_TRANSFER_MAX), energyOpts);
            }
        }

        // Congestion relief: drain terminal toward storage, keeping export buffer.
        if (this.isStructureNearFull(terminal)
            && terminalEnergy > TERMINAL_ENERGY_BUFFER + BALANCE_MIN_TRANSFER) {
            if (storageFree > BALANCE_MIN_TRANSFER) {
                return this.makeBalanceTask(terminal, storage, RESOURCE_ENERGY,
                    Math.min(terminalEnergy - TERMINAL_ENERGY_BUFFER, storageFree, ENERGY_TRANSFER_MAX),
                    {emergency: true});
            }
        }

        // Congestion relief: top up terminal export reserve from storage surplus
        // only when storage itself is full (cannot hold more bulk). The target
        // is the working send pile, not the 15k fee floor.
        if (this.isStructureNearFull(storage) && !this.isStructureNearFull(terminal)
            && storageEnergy > STORAGE_ENERGY_RESERVE + BALANCE_MIN_TRANSFER
            && terminalEnergy < energyTarget - BALANCE_MIN_TRANSFER) {
            if (terminalFree > BALANCE_MIN_TRANSFER) {
                return this.makeBalanceTask(storage, terminal, RESOURCE_ENERGY,
                    Math.min(storageEnergy - STORAGE_ENERGY_RESERVE, terminalFree,
                        energyTarget - terminalEnergy, ENERGY_TRANSFER_MAX));
            }
        }

        // Maintain terminal export reserve from storage — only after storage has met its reserve
        // and storage is not the right place for more (has free capacity still OK for small reserve).
        if (!this.isStructureNearFull(terminal) && !this.isStructureNearFull(storage)
            && terminalEnergy < energyLow
            && storageEnergy > STORAGE_ENERGY_RESERVE + energyTarget) {
            return this.makeBalanceTask(storage, terminal, RESOURCE_ENERGY,
                Math.min(energyTarget - terminalEnergy, storageEnergy - STORAGE_ENERGY_RESERVE,
                    terminalFree, ENERGY_TRANSFER_MAX));
        }

        // The 15k send buffer strands a few thousand next to an empty storage.
        // Recovery, empty storage, or a short spawn bank keep only the fee reserve.
        const terminalRetain = terminalEnergyFloor(this.room);
        const drainable = Math.max(0, terminalEnergy - terminalRetain);

        // Storage is primary: pull from terminal into storage when local reserve is low.
        if (drainable >= BALANCE_MIN_TRANSFER && storageFree >= BALANCE_MIN_TRANSFER) {
            if (storageEnergy < STORAGE_ENERGY_RESERVE) {
                return this.makeBalanceTask(terminal, storage, RESOURCE_ENERGY,
                    Math.min(drainable, STORAGE_ENERGY_RESERVE - storageEnergy, storageFree, ENERGY_TRANSFER_MAX));
            }

            if (FactoryControl.shouldContinueBatteryUnpack(this.room) && storageEnergy < 5000) {
                return this.makeBalanceTask(terminal, storage, RESOURCE_ENERGY,
                    Math.min(drainable, STORAGE_ENERGY_RESERVE - storageEnergy, storageFree, ENERGY_TRANSFER_MAX));
            }
        }

        // Consolidate terminal excess above the export ceiling into storage bulk.
        if (terminalEnergy > energyHigh && storageFree >= BALANCE_MIN_TRANSFER) {
            return this.makeBalanceTask(terminal, storage, RESOURCE_ENERGY,
                Math.min(terminalEnergy - energyHigh, storageFree, ENERGY_TRANSFER_MAX));
        }

        return null;
    }

    findBatteryStorageBalance(storage, terminal) {
        const terminalBats = terminal.store[RESOURCE_BATTERY] || 0;
        const storageBats = storage.store[RESOURCE_BATTERY] || 0;
        const terminalKeep = this.getKeepAmount(RESOURCE_BATTERY);
        const terminalTarget = this.getTerminalBatteryTarget();
        const storageFloor = this.getStorageBatteryFloor();
        const storageFree = storage.store.getFreeCapacity(RESOURCE_BATTERY);
        const terminalFree = terminal.store.getFreeCapacity(RESOURCE_BATTERY);

        // Top up terminal export reserve from storage surplus (storage stays primary).
        const restockTo = Math.max(terminalKeep, this.allyTerminalWant(RESOURCE_BATTERY));
        if (!this.isStructureNearFull(terminal) && !this.isStructureNearFull(storage)
            && terminalBats < restockTo
            && storageBats > storageFloor + BALANCE_KEEP_HYSTERESIS) {
            return this.makeBalanceTask(storage, terminal, RESOURCE_BATTERY,
                Math.min(terminalTarget - terminalBats, storageBats - storageFloor,
                    terminalFree, BATTERY_TRANSFER_MAX));
        }

        const terminalRetain = terminalKeep;
        const drainable = Math.max(0, terminalBats - terminalRetain);

        // Fill storage working stock from terminal when storage is below factory floor.
        if (drainable >= BALANCE_MIN_TRANSFER && storageBats < storageFloor && storageFree >= BALANCE_MIN_TRANSFER) {
            return this.makeBalanceTask(terminal, storage, RESOURCE_BATTERY,
                Math.min(drainable, storageFloor - storageBats, storageFree, BATTERY_TRANSFER_MAX));
        }

        // Consolidate terminal excess above export target into storage bulk.
        if (terminalBats > terminalTarget && storageFree >= BALANCE_MIN_TRANSFER) {
            return this.makeBalanceTask(terminal, storage, RESOURCE_BATTERY,
                Math.min(terminalBats - terminalTarget, storageFree, BATTERY_TRANSFER_MAX));
        }

        // Congestion relief: any drainable batteries when the export buffer is full.
        if (this.isStructureNearFull(terminal) && drainable >= BALANCE_MIN_TRANSFER
            && storageFree >= BALANCE_MIN_TRANSFER) {
            return this.makeBalanceTask(terminal, storage, RESOURCE_BATTERY,
                Math.min(drainable, storageFree, BATTERY_TRANSFER_MAX));
        }

        return null;
    }

    findSellOrderBalance(storage, terminal) {
        if (typeof IS_SEASON !== 'undefined' && IS_SEASON) return null;
        const terminalFree = terminal.store.getFreeCapacity();
        if (terminalFree < BALANCE_MIN_TRANSFER) return null;
        if (this.isStructureNearFull(terminal) && !this.isStructureNearFull(storage)) return null;

        const targets = roomSellTargets(this.room.name);
        for (const res in targets) {
            const sellTarget = targets[res];
            if (!sellTarget) continue;
            const amountNeeded = sellTarget - (terminal.store[res] || 0);
            if (amountNeeded >= BALANCE_MIN_TRANSFER && (storage.store[res] || 0) > 0) {
                return this.makeBalanceTask(storage, terminal, res, Math.min(amountNeeded, 5000, terminalFree));
            }
        }
        return null;
    }

    findExcessTerminalToStorage(storage, terminal, emergency = false) {
        const storageFree = storage.store.getFreeCapacity();
        const terminalUrgent = this.isStructureNearFull(terminal);
        const urgent = emergency || terminalUrgent;
        if (!urgent && this.usableFree(storage) < BALANCE_MIN_TRANSFER) return null;
        if (urgent && storageFree < BALANCE_MIN_TRANSFER) return null;

        const destCap = urgent ? storageFree : this.usableFree(storage);
        let bestRes = null;
        let bestAmt = 0;
        for (const resource in terminal.store) {
            if (resource === RESOURCE_ENERGY) continue;
            const excess = this.getTerminalDrainSurplus(terminal, resource, urgent);
            if (excess > bestAmt) {
                bestAmt = excess;
                bestRes = resource;
            }
        }
        if (!bestRes || bestAmt < BALANCE_MIN_TRANSFER) return null;
        return this.makeBalanceTask(terminal, storage, bestRes, Math.min(bestAmt, 5000, destCap),
            urgent ? {emergency: true} : undefined);
    }

    pickStorageOverflowResource(storage) {
        let best = null;
        let bestExcess = 0;
        for (const resource in storage.store) {
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) continue;
            const inStorage = storage.store[resource] || 0;
            const retain = this.getStorageRetainTarget(resource) || 0;
            const excess = Math.max(0, inStorage - retain);
            if (excess > bestExcess) {
                bestExcess = excess;
                best = {resource, excess};
            }
        }
        if (!best || best.excess < BALANCE_MIN_TRANSFER) return null;
        return best;
    }

    findTerminalFeeEnergy(storage, terminal) {
        if (!this.isStructureNearFull(storage)) return null;
        const terminalEnergy = terminal.store[RESOURCE_ENERGY] || 0;
        const storageEnergy = storage.store[RESOURCE_ENERGY] || 0;
        const terminalFree = terminal.store.getFreeCapacity(RESOURCE_ENERGY);
        // Tight storage used to stop at the 15k buffer. A terminal sitting
        // on that line still cannot pay a mineral fee. Fill toward the
        // working send target and leave the storage reserve in place.
        const target = typeof terminalEnergyTarget === 'function'
            ? terminalEnergyTarget()
            : (TERMINAL_ENERGY_BUFFER + 20000);
        if (terminalEnergy >= target - BALANCE_MIN_TRANSFER) return null;
        if (storageEnergy < BALANCE_MIN_TRANSFER || terminalFree < BALANCE_MIN_TRANSFER) return null;
        // Under the buffer, any storage energy can pay a fee. Above it, leave
        // the storage reserve and keep filling toward the working send target.
        const spare = terminalEnergy >= TERMINAL_ENERGY_BUFFER
            ? storageEnergy - STORAGE_ENERGY_RESERVE
            : storageEnergy;
        if (spare < BALANCE_MIN_TRANSFER) return null;
        return this.makeBalanceTask(storage, terminal, RESOURCE_ENERGY,
            Math.min(target - terminalEnergy, spare, terminalFree, ENERGY_TRANSFER_MAX),
            {allowCongestedTerminal: true});
    }

    findEnergyRescueSwap(storage, terminal) {
        if (!this.isStructureNearFull(storage) || !this.isStructureNearFull(terminal)) return null;
        const terminalEnergy = terminal.store[RESOURCE_ENERGY] || 0;
        if (terminalEnergy >= TERMINAL_ENERGY_BUFFER) return null;

        const storageEnergy = storage.store[RESOURCE_ENERGY] || 0;
        if (storageEnergy < BALANCE_MIN_TRANSFER) return null;

        const creepCap = this.creep.store.getCapacity() || 0;
        const half = Math.floor(creepCap / 2);
        if (half < BALANCE_MIN_TRANSFER) return null;

        let mineral = null;
        let mineralAmt = 0;
        for (const resource of Object.keys(terminal.store)) {
            if (resource === RESOURCE_ENERGY) continue;
            const amt = terminal.store[resource] || 0;
            if (amt > mineralAmt) {
                mineral = resource;
                mineralAmt = amt;
            }
        }
        if (!mineral || mineralAmt < BALANCE_MIN_TRANSFER) return null;

        const amount = Math.min(
            TERMINAL_ENERGY_BUFFER - terminalEnergy,
            storageEnergy,
            mineralAmt,
            half,
            5000
        );
        if (amount < BALANCE_MIN_TRANSFER) return null;

        const task = this.makeBalanceTask(storage, terminal, RESOURCE_ENERGY, amount, {swap: true});
        if (!task) return null;
        task.swapReverse = {
            withdrawTarget: terminal.id,
            deliveryTarget: storage.id,
            resource: mineral,
            amount
        };
        return task;
    }

    findCongestionSwap(storage, terminal) {
        if (!this.isStructureNearFull(storage) || !this.isStructureNearFull(terminal)) return null;

        const creepCap = this.creep.store.getCapacity() || 0;
        const half = Math.floor(creepCap / 2);
        if (half < BALANCE_MIN_TRANSFER) return null;

        const overflow = this.pickStorageOverflowResource(storage);
        if (!overflow) return null;

        const terminalEnergy = terminal.store[RESOURCE_ENERGY] || 0;
        let reverseResource = null;
        let reverseAvail = 0;
        if (terminalEnergy > TERMINAL_ENERGY_BUFFER + BALANCE_MIN_TRANSFER) {
            reverseResource = RESOURCE_ENERGY;
            reverseAvail = terminalEnergy - TERMINAL_ENERGY_BUFFER;
        } else {
            for (const resource of Object.keys(terminal.store)) {
                if (resource === overflow.resource || resource === RESOURCE_ENERGY) continue;
                const amt = terminal.store[resource] || 0;
                if (amt > reverseAvail) {
                    reverseResource = resource;
                    reverseAvail = amt;
                }
            }
        }
        if (!reverseResource || reverseAvail < BALANCE_MIN_TRANSFER) return null;

        const amount = Math.min(overflow.excess, reverseAvail, half, 5000);
        if (amount < BALANCE_MIN_TRANSFER) return null;

        const task = this.makeBalanceTask(storage, terminal, overflow.resource, amount, {swap: true});
        if (!task) return null;
        task.swapReverse = {
            withdrawTarget: terminal.id,
            deliveryTarget: storage.id,
            resource: reverseResource,
            amount
        };
        return task;
    }

    findStorageOverflowToTerminal(storage, terminal) {
        const terminalFree = terminal.store.getFreeCapacity();
        if (terminalFree < BALANCE_MIN_TRANSFER) return null;

        const storageCongested = this.isStructureNearFull(storage);
        // Near-full terminal is fine when storage is the problem — any free
        // slot is an export slot for the warehouse pile.
        if (!storageCongested && this.isStructureNearFull(terminal)) return null;

        let batteryTask = null;
        let bestRes = null;
        let bestAmount = 0;
        let bestOpts;
        for (const resource in storage.store) {
            if (resource === RESOURCE_ENERGY) continue;
            if (resource === RESOURCE_BATTERY) {
                if (!batteryTask) {
                    const t = this.findBatteryStorageBalance(storage, terminal);
                    if (t && t.withdrawTarget === storage.id) batteryTask = t;
                }
                continue;
            }

            const inStorage = storage.store[resource] || 0;
            if (inStorage < BALANCE_MIN_TRANSFER) continue;

            // Normal: only move above storage retain target, capped by terminal export ceiling.
            // Storage full: ignore export ceiling so bulk can enter the terminal for
            // pressure sends. Keep only the local keep floor in storage.
            const retain = this.getStorageRetainTarget(resource);
            if (!storageCongested && !retain && !this.getKeepAmount(resource)) continue;

            const excess = Math.max(0, inStorage - retain);
            if (excess < BALANCE_MIN_TRANSFER) continue;

            const inTerminal = terminal.store[resource] || 0;
            let maxToTerminal = terminalFree;
            if (!storageCongested) {
                const exportCeiling = this.getTerminalStockTarget(resource);
                if (inTerminal >= exportCeiling) continue;
                maxToTerminal = Math.min(maxToTerminal, exportCeiling - inTerminal);
            }

            const amount = Math.min(excess, 5000, maxToTerminal);
            if (amount > bestAmount) {
                bestAmount = amount;
                bestRes = resource;
                bestOpts = storageCongested ? {allowCongestedTerminal: true} : undefined;
            }
        }
        if (batteryTask) return batteryTask;
        if (!bestRes) return null;
        return this.makeBalanceTask(storage, terminal, bestRes, bestAmount, bestOpts);
    }

    findOverflowRelief(storage, terminal) {
        const terminalCongested = this.isStructureNearFull(terminal);
        const storageCongested = this.isStructureNearFull(storage);
        if (!terminalCongested && !storageCongested) return null;

        if (storageCongested) {
            const feeTask = this.findTerminalFeeEnergy(storage, terminal);
            if (feeTask) return feeTask;
            const fill = this.findStorageOverflowToTerminal(storage, terminal);
            if (fill) return fill;
        }

        if (terminalCongested && storageCongested) {
            const rescue = this.findEnergyRescueSwap(storage, terminal);
            if (rescue) return rescue;
            const swap = this.findCongestionSwap(storage, terminal);
            if (swap) return swap;
            const energyTask = this.findEnergyStorageBalance(storage, terminal);
            if (energyTask) return energyTask;
            return null;
        }

        if (terminalCongested) {
            const drain = this.findExcessTerminalToStorage(storage, terminal, true);
            if (drain) return drain;
            const energyTask = this.findEnergyStorageBalance(storage, terminal);
            if (energyTask && energyTask.withdrawTarget === terminal.id) return energyTask;
            return null;
        }

        const batteryTask = this.findBatteryStorageBalance(storage, terminal);
        if (batteryTask) return batteryTask;
        return this.findEnergyStorageBalance(storage, terminal);
    }

    findIdleExportToTerminal(storage, terminal) {
        if (!storage || !terminal) return null;
        if (this.isStructureNearFull(terminal) || this.isStructureNearFull(storage)) return null;
        const terminalFree = terminal.store.getFreeCapacity();
        if (terminalFree < BALANCE_MIN_TRANSFER) return null;

        for (const resource in storage.store) {
            if (resource === RESOURCE_ENERGY || resource === RESOURCE_BATTERY) continue;
            if (this.getKeepAmount(resource)) continue;
            const inStorage = storage.store[resource] || 0;
            if (inStorage < BALANCE_MIN_TRANSFER) continue;
            const inTerminal = terminal.store[resource] || 0;
            const target = this.getTerminalStockTarget(resource);
            if (inTerminal >= target) continue;
            const amount = Math.min(
                inStorage,
                target - inTerminal,
                5000,
                terminalFree
            );
            if (amount < BALANCE_MIN_TRANSFER) continue;
            const task = this.makeBalanceTask(storage, terminal, resource, amount);
            if (task) return task;
        }
        return null;
    }

    findDeficitStorageToTerminal(storage, terminal) {
        const terminalFree = this.usableFree(terminal);
        if (terminalFree < 1000 || this.isStructureNearFull(storage)) return null;

        const candidates = [];
        const boosts = boostSet();
        for (const resource of Object.keys(storage.store)) {
            if (resource === RESOURCE_ENERGY) continue;
            const keep = this.getKeepAmount(resource);
            const isBoost = !!(boosts && boosts.has(resource));
            if (!keep && !isBoost) continue;
            const deficit = this.getTerminalShortfall(terminal, resource);
            if (deficit < BALANCE_MIN_TRANSFER || !(storage.store[resource] > 0)) continue;
            candidates.push({resource, deficit, priority: deficit / (keep || TERMINAL_EXPORT_CEILING)});
        }
        candidates.sort((a, b) => b.priority - a.priority);

        for (const {resource, deficit} of candidates) {
            const task = this.makeBalanceTask(storage, terminal, resource, Math.min(deficit, 5000, terminalFree));
            if (task) return task;
        }
        return null;
    }

    findBalancingTask(storage, terminal) {
        if (!storage || !terminal) return null;
        const roomName = this.room && this.room.name;
        const mark = (tag, start) => {
            if (typeof noteHot === 'function') {
                noteHot('wh.' + tag, roomName, Game.cpu.getUsed() - start);
            }
        };

        // A packed terminal has to drain before more mineral will fit.
        // Otherwise a siege export is staged before overflow and energy, or
        // the hub manager spends the hold filling unrelated piles.
        let overflowTask = null;
        if (this.isStructureNearFull(terminal)) {
            let t = Game.cpu.getUsed();
            overflowTask = this.findOverflowRelief(storage, terminal);
            mark('ov', t);
            if (overflowTask) return overflowTask;
        }

        let t = Game.cpu.getUsed();
        const networkBoost = this.findNetworkBoostExport(storage, terminal);
        mark('net', t);
        if (networkBoost) return networkBoost;

        if (!overflowTask) {
            t = Game.cpu.getUsed();
            overflowTask = this.findOverflowRelief(storage, terminal);
            mark('ov', t);
            if (overflowTask) return overflowTask;
        }

        t = Game.cpu.getUsed();
        const factoryTask = this.findFactoryStorageBalance(storage, terminal);
        mark('fc', t);
        if (factoryTask) return factoryTask;

        const terminalUrgent = this.isStructureNearFull(terminal);

        // Drain export overflow before topping terminal for sells or keep targets.
        t = Game.cpu.getUsed();
        const drainTask = this.findExcessTerminalToStorage(storage, terminal, terminalUrgent);
        mark('dr', t);
        if (drainTask) return drainTask;

        t = Game.cpu.getUsed();
        const energyTask = this.findEnergyStorageBalance(storage, terminal);
        mark('en', t);
        if (energyTask) return energyTask;

        t = Game.cpu.getUsed();
        const batteryTask = this.findBatteryStorageBalance(storage, terminal);
        mark('ba', t);
        if (batteryTask) return batteryTask;

        t = Game.cpu.getUsed();
        const sellTask = this.findSellOrderBalance(storage, terminal);
        mark('sl', t);
        if (sellTask) return sellTask;

        t = Game.cpu.getUsed();
        const allyExport = this.findAllyExportToTerminal(storage, terminal);
        mark('al', t);
        if (allyExport) return allyExport;

        t = Game.cpu.getUsed();
        const idleExport = this.findIdleExportToTerminal(storage, terminal);
        mark('id', t);
        if (idleExport) return idleExport;

        t = Game.cpu.getUsed();
        const deficit = this.findDeficitStorageToTerminal(storage, terminal);
        mark('df', t);
        return deficit;
    }

    // Chain compatible lab tasks to the primary so we make one trip for many
    // deliveries (fill case) or many pickups (empty case). Dispatch on the
    // primary's shape:
    //   - delivery to a lab → fill: same withdrawTarget supplies more labs
    //   - withdraw from a lab → empty: same deliveryTarget drains more labs
    // Anything else (factory loads, tower fills, balancing) stays single-task.
    batchTasks(primary) {
        const tasks = [primary];
        const source = Game.getObjectById(primary.withdrawTarget);
        const destination = Game.getObjectById(primary.deliveryTarget);
        if (!source || !destination) return tasks;

        const capacity = this.creep.store.getCapacity();
        if (primary.amount) primary.amount = Math.min(primary.amount, capacity);
        const primaryShare = Math.min(primary.amount || capacity, capacity);
        let remaining = capacity - primaryShare;

        if (primary.swapReverse && remaining >= BALANCE_MIN_TRANSFER) {
            const rev = primary.swapReverse;
            const take = Math.min(rev.amount, remaining);
            if (take >= BALANCE_MIN_TRANSFER) {
                tasks.push({
                    withdrawTarget: rev.withdrawTarget,
                    deliveryTarget: rev.deliveryTarget,
                    resource: rev.resource,
                    amount: take
                });
            }
            return tasks;
        }

        if (destination.structureType === STRUCTURE_LAB && source.store) {
            // Re-allocate the whole carry so a 2000-unit hub request does not
            // eat the load and skip the other hub mineral sitting in the same store.
            this.batchLabFills(tasks, source, capacity);
        } else if (remaining > 0 && source.structureType === STRUCTURE_LAB && destination.store) {
            // Empties go to storage, so minerals can share one trip. While a
            // boost claim is live, only the labs that claim holds are batched.
            // Fill pickups stay guarded by dumpUnrelatedBeforeBoost (seed 5).
            const claims = this.liveClaimState(this.room.labs || []);
            this.batchLabEmpties(tasks, destination, remaining, claims.any);
        }
        return tasks;
    }

    batchLabFills(tasks, source, capacity) {
        const primary = tasks[0];
        const usedDeliveries = new Set(tasks.map(t => t.deliveryTarget));
        const mineralExtras = [];
        const energyExtras = [];

        for (const lab of this.room.labs) {
            if (usedDeliveries.has(lab.id)) continue;
            const candidate = this.candidateLabFill(lab, source);
            if (!candidate || candidate.amount <= 0) continue;
            usedDeliveries.add(lab.id);
            if (candidate.resource === RESOURCE_ENERGY) energyExtras.push(candidate);
            else mineralExtras.push(candidate);
        }

        const primaryIsEnergy = primary.resource === RESOURCE_ENERGY;
        const first = primaryIsEnergy ? energyExtras : mineralExtras;
        const second = primaryIsEnergy ? mineralExtras : energyExtras;

        const primaryDest = Game.getObjectById(primary.deliveryTarget);
        const destMem = primaryDest && this.room.memory._structureMemory
            && this.room.memory._structureMemory[primaryDest.id];
        // Wave boost labs: fill one mineral to the pooled waitFor amount
        // before sprinkling leftover carry on the next boost. Hub inputs
        // still share the load so both reactions stay fed.
        const greedyBoost = !primaryIsEnergy && !!(destMem && destMem.neededBoost);

        // One reagent per boost fill. Leftover carry used to pick up the next
        // wave mineral from the same store (mixed 1,240 load, seed 5).
        const fillExtras = greedyBoost
            ? first.filter(t => t.resource === primary.resource)
            : first;
        this.allocateFillAmounts([primary, ...fillExtras], source, capacity, greedyBoost);
        for (const t of fillExtras) {
            if (t.amount > 0) tasks.push(t);
        }

        const used = tasks.reduce((sum, t) => sum + (t.amount || 0), 0);
        const leftover = capacity - used;
        if (leftover > 0 && second.length && !greedyBoost) {
            this.allocateFillAmounts(second, source, leftover);
            for (const t of second) {
                if (t.amount > 0) tasks.push(t);
            }
        }

        if (primary.amount <= 0 && tasks.length > 1) {
            const idx = tasks.indexOf(primary);
            if (idx >= 0) tasks.splice(idx, 1);
        }
    }

    allocateFillAmounts(candidates, source, capacity, greedy) {
        if (!candidates.length || capacity <= 0) return 0;
        for (const t of candidates) {
            const dest = Game.getObjectById(t.deliveryTarget);
            let destFree = dest && dest.store ? dest.store.getFreeCapacity(t.resource) : Infinity;
            if (dest && dest.structureType === STRUCTURE_LAB && t.resource !== RESOURCE_ENERGY) {
                const slot = boostClaim.mineralFree(dest, t.resource);
                if (slot > 0) destFree = slot;
            }
            t.amount = Math.min(t.amount == null ? destFree : t.amount, destFree);
            if (!(t.amount > 0)) t.amount = 0;
        }
        const live = candidates.filter(t => t.amount > 0);
        if (!live.length) return capacity;

        const needs = live.map(t => t.amount);
        const totalNeed = needs.reduce((sum, n) => sum + n, 0);
        if (totalNeed > capacity) {
            if (greedy) {
                let remaining = capacity;
                for (let i = 0; i < live.length; i++) {
                    const take = Math.min(needs[i], remaining);
                    live[i].amount = take;
                    remaining -= take;
                }
            } else {
                const n = live.length;
                const floorShare = Math.floor(capacity / n);
                const assigned = needs.map(need => Math.min(need, floorShare));
                let remaining = capacity - assigned.reduce((sum, a) => sum + a, 0);
                for (let i = 0; i < n && remaining > 0; i++) {
                    const more = Math.min(needs[i] - assigned[i], remaining);
                    assigned[i] += more;
                    remaining -= more;
                }
                for (let i = 0; i < n; i++) live[i].amount = assigned[i];
            }
        }

        if (source && source.store) {
            const taken = {};
            for (const t of live) {
                const avail = (source.store[t.resource] || 0) - (taken[t.resource] || 0);
                t.amount = Math.min(t.amount, Math.max(0, avail));
                taken[t.resource] = (taken[t.resource] || 0) + t.amount;
            }
        }

        for (const t of candidates) {
            if (!live.includes(t)) t.amount = 0;
        }
        return Math.max(0, capacity - live.reduce((sum, t) => sum + (t.amount || 0), 0));
    }

    labHasLiveClaim(lab) {
        const mem = lab && this.claimRecord(lab);
        return !!(mem && mem.neededBoost);
    }

    // claimOnly: while a boost claim is live, only labs that hold a claim
    // are emptied on this trip, so the claim fill is not delayed by others.
    batchLabEmpties(tasks, destination, remaining, claimOnly) {
        const usedSources = new Set(tasks.map(t => t.withdrawTarget));

        for (const lab of this.room.labs) {
            if (usedSources.has(lab.id)) continue;
            if (claimOnly && !this.labHasLiveClaim(lab)) continue;
            const candidate = this.candidateLabEmpty(lab, destination);
            if (!candidate || candidate.amount <= 0) continue;
            const take = Math.min(candidate.amount, remaining);
            if (take <= 0) continue;
            candidate.amount = take;
            tasks.push(candidate);
            usedSources.add(lab.id);
            remaining -= take;
            if (remaining <= 0) break;
        }
    }

    // Mirrors findTask lab empties: a lab holds a mineral it shouldn't,
    // either because it's been repurposed (boost/itemNeeded mismatch) or it's
    // accumulated stale product. Returns null when the lab's contents are
    // legitimate or empty.
    candidateLabEmpty(lab, destination) {
        if (!lab.mineralType) return null;
        const structMem = this.room.memory._structureMemory;
        const mem = structMem && structMem[lab.id];
        const itemNeeded = mem && mem.itemNeeded;
        const neededBoost = mem && mem.neededBoost;
        const producingBoost = this.room.memory.producingBoost;
        const hubIds = this.getHubLabIds();
        if (this.holdBoostMineral(lab, mem)) return null;
        const outputClogged = producingBoost
            && this.isLabOutputClogged(lab, producingBoost, hubIds, mem);
        const wrongType = (itemNeeded && lab.mineralType !== itemNeeded) ||
            (neededBoost && lab.mineralType !== neededBoost) ||
            outputClogged ||
            (!itemNeeded && !neededBoost &&
                (lab.mineralType !== producingBoost || lab.store[lab.mineralType] >= LAB_OUTPUT_DRAIN_MIN));
        if (!wrongType) return null;
        const amount = lab.store[lab.mineralType];
        if (amount <= 0) return null;
        return {
            withdrawTarget: lab.id,
            deliveryTarget: destination.id,
            resource: lab.mineralType,
            amount
        };
    }

    candidateLabFill(lab, source) {
        const structMem = this.room.memory._structureMemory;
        const mem = structMem && structMem[lab.id];
        // Boost reservation refill (mirrors findTask lab boost fill).
        if (mem && mem.neededBoost) {
            const res = mem.neededBoost;
            const slot = boostClaim.mineralFree(lab, res);
            if (this.labCanAcceptResource(lab, res) &&
                slot > 0 &&
                (lab.store[res] || 0) < (mem.amount || 0) &&
                source.store[res] > 0) {
                return {
                    withdrawTarget: source.id,
                    deliveryTarget: lab.id,
                    resource: res,
                    amount: Math.min((mem.amount || 0) - (lab.store[res] || 0), source.store[res], slot)
                };
            }
            if (source.store[RESOURCE_ENERGY] > 0) {
                const need = this.boostEnergyTarget(lab, mem);
                const have = lab.store[RESOURCE_ENERGY] || 0;
                if (have < need && lab.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
                    return {
                        withdrawTarget: source.id,
                        deliveryTarget: lab.id,
                        resource: RESOURCE_ENERGY,
                        amount: Math.min(need - have, lab.store.getFreeCapacity(RESOURCE_ENERGY), source.store[RESOURCE_ENERGY])
                    };
                }
            }
            return null;
        }
        // Reaction input refill (mirrors findTask itemNeeded path).
        if (mem && mem.itemNeeded) {
            const res = mem.itemNeeded;
            if (this.hubLabNeedsFill(lab, res) && source.store[res] > 0) {
                const cap = lab.store.getCapacity(res);
                const goal = (mem.spinCap > 0) ? mem.spinCap : cap;
                const have = lab.store.getUsedCapacity(res) || 0;
                return {
                    withdrawTarget: source.id,
                    deliveryTarget: lab.id,
                    resource: res,
                    amount: Math.min(Math.max(0, goal - have), source.store[res])
                };
            }
            return null;
        }
        // Output-lab energy from the same store (only leftover carry after minerals).
        if (source.store[RESOURCE_ENERGY] > 0 && this.outputLabNeedsEnergy(lab)) {
            return {
                withdrawTarget: source.id,
                deliveryTarget: lab.id,
                resource: RESOURCE_ENERGY,
                amount: Math.min(lab.store.getFreeCapacity(RESOURCE_ENERGY), source.store[RESOURCE_ENERGY])
            };
        }
        return null;
    }

    taskAmount(task) {
        return task.amount == null ? Infinity : task.amount;
    }

    dropTask(task) {
        if (!this.creep.memory.tasks) return;
        this.creep.memory.tasks = this.creep.memory.tasks.filter(t => t !== task);
        if (!this.creep.memory.tasks.length) this.creep.memory.tasks = undefined;
    }

    executePickup(task) {
        const withdrawTarget = Game.getObjectById(task.withdrawTarget);
        if (!withdrawTarget) {
            this.dropTask(task);
            return false;
        }

        if (task.resource) this.creep.say(String(task.resource).slice(0, 3));

        if (!this.creep.pos.isNearTo(withdrawTarget)) {
            this.moveToTaskTarget(withdrawTarget, task.resource);
            return true;
        }

        const amount = Math.min(
            this.taskAmount(task),
            this.creep.store.getFreeCapacity(),
            withdrawTarget.store ? (withdrawTarget.store[task.resource] || 0) : Infinity
        );
        if (!(amount > 0) && !(withdrawTarget instanceof Resource)) {
            this.dropTask(task);
            return false;
        }
        const result = withdrawTarget instanceof Resource
            ? this.creep.pickup(withdrawTarget)
            : this.creep.withdraw(withdrawTarget, task.resource, amount);

        if (result !== OK) {
            this.dropTask(task);
            return false;
        }

        task.pickedUp = true;
        // Prefer ANY remaining pickup over starting deliveries — for fill
        // batches the next pickup is at the same source (no-op move), for
        // empty batches it's the next lab to drain. Only switch to delivery
        // once everything is loaded.
        const nextPickup = this.creep.memory.tasks && this.creep.memory.tasks.find(t => !t.pickedUp);
        if (nextPickup) {
            const target = Game.getObjectById(nextPickup.withdrawTarget);
            if (target) this.moveToTaskTarget(target, nextPickup.resource);
        } else if (this.creep.memory.tasks) {
            const nextDelivery = this.creep.memory.tasks.find(t => t.pickedUp);
            if (nextDelivery) {
                const target = Game.getObjectById(nextDelivery.deliveryTarget);
                if (target) this.moveToTaskTarget(target, nextDelivery.resource);
            }
        }
        return true;
    }

    executeDelivery(task) {
        const deliveryTarget = Game.getObjectById(task.deliveryTarget);
        const labBlocked = deliveryTarget
            && deliveryTarget.structureType === STRUCTURE_LAB
            && !this.labCanAcceptResource(deliveryTarget, task.resource);
        let destFree = deliveryTarget && deliveryTarget.store
            ? deliveryTarget.store.getFreeCapacity(task.resource)
            : 0;
        if (deliveryTarget && deliveryTarget.structureType === STRUCTURE_LAB && task.resource !== RESOURCE_ENERGY) {
            const slot = boostClaim.mineralFree(deliveryTarget, task.resource);
            if (slot > 0) destFree = slot;
        }
        if (!deliveryTarget || labBlocked || !(destFree > 0)) {
            this.dropTask(task);
            return this.fallbackDelivery();
        }

        if (task.resource) this.creep.say(String(task.resource).slice(0, 3));

        if (!this.creep.pos.isNearTo(deliveryTarget)) {
            this.moveToTaskTarget(deliveryTarget, task.resource);
            return true;
        }

        const transferAmount = Math.min(
            this.taskAmount(task),
            this.creep.store[task.resource] || 0,
            destFree
        );
        if (!(transferAmount > 0)) {
            this.dropTask(task);
            return this.fallbackDelivery();
        }
        const transferred = this.creep.transfer(deliveryTarget, task.resource, transferAmount);
        if (transferred === OK) {
            noteNukerEnergyDeposit(deliveryTarget, task.resource, transferAmount);
            this.dropTask(task);
            const next = this.creep.memory.tasks
                && this.creep.memory.tasks.find(t => t.pickedUp && this.creep.store[t.resource] > 0);
            if (next) {
                const target = Game.getObjectById(next.deliveryTarget);
                if (target) this.moveToTaskTarget(target, next.resource);
            } else {
                this.leaveBoostStand(deliveryTarget);
            }
            return true;
        }
        const rejected = typeof ERR_INVALID_TARGET !== 'undefined' ? ERR_INVALID_TARGET : -7;
        if (transferred === rejected && deliveryTarget.structureType === STRUCTURE_LAB && task.resource !== RESOURCE_ENERGY) {
            const mem = this.room.memory._structureMemory && this.room.memory._structureMemory[deliveryTarget.id];
            if (mem) mem.boostReject = Game.time;
        }
        this.dropTask(task);
        return this.fallbackDelivery();
    }

    fallbackDelivery() {
        const resource = Object.keys(this.creep.store).find(r => this.creep.store[r] > 0);
        if (!resource) return false;

        const labStructMem = this.room.memory._structureMemory;
        const deliveryTarget = this.room.labs.find(s => {
                const mem = labStructMem && labStructMem[s.id];
                return mem && mem.neededBoost === resource
                    && this.labCanAcceptResource(s, resource)
                    && s.store.getUsedCapacity(resource) < mem.amount;
            })
            || [this.room.storage, this.room.terminal].find(s => s && s.store.getFreeCapacity() >= BALANCE_MIN_TRANSFER
                && !(s.structureType === STRUCTURE_TERMINAL && this.isStructureNearFull(s)))
            || this.room.storage || this.room.terminal;

        if (!deliveryTarget) {
            this.creep.drop(resource);
            return true;
        }

        if (this.creep.pos.isNearTo(deliveryTarget)) {
            this.creep.transfer(deliveryTarget, resource);
        } else {
            this.creep.shibMove(deliveryTarget);
        }
        return true;
    }
}

profiler.registerClass(RoleLabTech, 'LabTech');

RoleLabTech.noteEdCount = noteEdCount;
RoleLabTech.hasLiveColonyHauler = hasLiveColonyHauler;

// Nuker energy from storage. Spare energy and the storage reserve bound the
// load, so the nuker never drains a room below its working bank.
function planNukerEnergyDuty(room, storage, cap) {
    const nuker = room && room.nuker;
    if (!nuker || !nuker.store || !storage || !storage.store) return null;
    const free = nuker.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
    if (free <= 0) return null;
    if (!roomCanAffordNukerEnergy(room)) return null;
    const banked = (storage.store[RESOURCE_ENERGY] || 0) - STORAGE_ENERGY_RESERVE;
    let amount = Math.min(free, banked, nukerEnergySpare(room));
    if (cap > 0) amount = Math.min(amount, cap);
    if (!(amount > 0)) return null;
    return {
        withdrawTarget: storage.id,
        deliveryTarget: nuker.id,
        resource: RESOURCE_ENERGY,
        amount: amount,
    };
}

// Duties labTech hands to a live colony hauler, in run order. Reuses the
// labTech finders so both paths plan the same work. Null when nothing is due.
let haulerDutyTick = -1;
const haulerDutyMemo = Object.create(null);

RoleLabTech.planHaulerDuty = function (room, creep) {
    if (!room) return null;
    if (room.memory && room.memory.evacuate) return null;
    const cap = (creep && creep.store && creep.store.getCapacity()) || 0;
    if (haulerDutyTick !== Game.time) {
        haulerDutyTick = Game.time;
        for (const k in haulerDutyMemo) delete haulerDutyMemo[k];
    }
    const key = room.name + '|' + cap;
    if (Object.prototype.hasOwnProperty.call(haulerDutyMemo, key)) return haulerDutyMemo[key];
    const planner = Object.create(RoleLabTech.prototype);
    planner.room = room;
    planner.haulerDutyPlanner = true;
    planner.creep = {
        memory: {role: 'hauler'},
        store: {
            getCapacity: () => cap,
            getFreeCapacity: () => cap,
            getUsedCapacity: () => 0,
        },
    };
    const storage = room.storage;
    const terminal = room.terminal;
    const factory = room.factory;
    const storeTarget = planner.pickStoreTarget(storage, terminal);
    let task = planner.findPowerSpawnFeed(room.powerSpawn);
    if (!task && factory) {
        task = planner.findBatteryConversionTask(factory, storage, terminal)
            || planner.findFactoryResidueTask(factory, storage, terminal)
            || planner.findFactoryRecipeFeedTask(factory, storage, terminal);
    }
    if (!task) task = planner.findNukerGhodiumTask(room.nuker);
    // Off-hub nuker energy is a moved duty too. Without it here, a room with
    // no live hauler plans nothing for the nuker and labTechWanted stays false.
    if (!task) task = planNukerEnergyDuty(room, storage, cap);
    if (!task) task = planner.findGroundCleanupTask(storeTarget);
    if (!task) task = planner.findContainerCleanupTask(storeTarget, true);
    if (!task) task = planner.findContainerCleanupTask(storeTarget, false);
    if (!task && storage && terminal) {
        const relief = planner.findOverflowRelief(storage, terminal);
        if (relief && !relief.swapReverse) task = relief;
    }
    if (!task && storage && terminal) task = planner.findAllyEnergyExport(storage, terminal);
    const planned = task || null;
    haulerDutyMemo[key] = planned;
    return planned;
};

RoleLabTech.planAllyExportTask = function (room, carry) {
    if (!room || !room.storage || !room.terminal) return null;
    const cap = carry || 0;
    const planner = Object.create(RoleLabTech.prototype);
    planner.room = room;
    planner.creep = {
        memory: {role: 'hubManager'},
        store: {
            getCapacity: () => cap,
            getFreeCapacity: () => cap,
            getUsedCapacity: () => 0,
        },
    };
    const task = planner.findAllyExportToTerminal(room.storage, room.terminal);
    if (!task) return null;
    if (task.amount) task.amount = Math.min(task.amount, cap);
    return task;
};

RoleLabTech.planWarehouseTask = function (room, carry) {
    if (!room || !room.storage || !room.terminal) return null;
    // Evacuating rooms do not rebalance storage and terminal. module.evacuate
    // plans the only moves (storage onto the terminal).
    if (room.memory && room.memory.evacuate) return null;
    const cap = carry || 0;
    const heap = global.roomHeap ? global.roomHeap(room.name) : null;
    const reuse = (cached) => warehouseTaskFromCache(cached, cap);

    // Live cached task: keep using it. Exact energy counts used to change the
    // fingerprint every tick and rebuild findBalancingTask (~40 CPU) billed
    // as hubManager.
    if (heap && heap.warehousePlan) {
        // A plan older than the TTL is rebuilt, not replayed.
        const stale = heap.warehousePlanTick == null
            || Game.time - heap.warehousePlanTick >= WAREHOUSE_PLAN_TTL;
        const task = stale ? null : reuse(heap.warehousePlan);
        if (task) return task;
        heap.warehousePlan = null;
    }

    const fp = warehouseInventoryFp(room);
    if (heap && heap.warehousePlanFp === fp && heap.warehousePlanTick
        && heap.warehousePlanTick + WAREHOUSE_PLAN_TTL > Game.time) {
        return null;
    }

    // One room rebuilds per stagger tick. Full-store plans are 40–80 CPU.
    if (Game.time % WAREHOUSE_REBUILD_STAGGER !== warehousePhase(room.name)) {
        return null;
    }

    const planner = Object.create(RoleLabTech.prototype);
    planner.room = room;
    planner.creep = {
        memory: {role: 'hubManager'},
        store: {
            getCapacity: () => cap,
            getFreeCapacity: () => cap,
            getUsedCapacity: () => 0,
        },
    };
    const t0 = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.getUsed) ? Game.cpu.getUsed() : 0;
    const task = planner.findBalancingTask(room.storage, room.terminal);
    const spent = ((typeof Game !== 'undefined' && Game.cpu && Game.cpu.getUsed) ? Game.cpu.getUsed() : t0) - t0;
    if (typeof noteHot === 'function') noteHot('wh', room.name, spent);
    if (heap) {
        heap.warehousePlanTick = Game.time;
        heap.warehousePlan = task || null;
        heap.warehousePlanFp = fp;
    }
    if (!task) return null;
    if (task.amount) task.amount = Math.min(task.amount, cap);
    return task;
};

RoleLabTech.TASK_STALL_TICKS = TASK_STALL_TICKS;

// Direct terminal energy drain, bypassing the cached warehouse plan. Used by
// the hub manager so an idle hub never waits on a stale null plan.
RoleLabTech.planTerminalEnergyDrain = function (room, carry) {
    if (!room || !room.storage || !room.terminal) return null;
    const cap = carry || 0;
    const planner = Object.create(RoleLabTech.prototype);
    planner.room = room;
    const task = planner.findTerminalEnergyDrain(room.storage, room.terminal);
    if (!task) return null;
    if (task.amount) task.amount = Math.min(task.amount, cap);
    return task;
};

module.exports = RoleLabTech;
module.exports.warehouseTaskFromCache = warehouseTaskFromCache;
module.exports.planWarehouseTask = RoleLabTech.planWarehouseTask;
module.exports.WAREHOUSE_PLAN_TTL = WAREHOUSE_PLAN_TTL;
module.exports.BALANCE_MIN_TRANSFER = BALANCE_MIN_TRANSFER;
module.exports.empireRemoteNeed = empireRemoteNeed;
