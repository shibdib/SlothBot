/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Spawn execution: pull from queue, spawn creeps, renew, boost pre-reservation.
 */

const spawnState = require('spawnState');
const {usableEnergyState, rcl8SurplusUpgradeWork} = require('spawnFlow');
const {getCreepCount} = require('spawnCounts');
const {
    ownedSpawnCount, isColonyEarlyRush, roomInSpawnRecovery,
    recoverySpawnEnergy, SPAWN_STALL_TICKS,
} = require('bodyHelpers');
const BodyGenerator = require('module.bodyGenerator');
const remoteMining = require('remoteMining');
const {
    getQueue, generateCreepName, queueCacheKey,
    isWaitForLongbowWave, pickActiveWave, waveSpawnDemand, maxMilitaryReserve,
    clearQueueEntry,
} = require('spawnQueue');


const {spawnDirectionsForRole, hubSlotSpawnDirection} = require('spawnHub');
const {tryReassignIdle, REASSIGNED} = require('idleReuse');
let idleMilitary;
const {warehouseAmount} = require('termKeep');
const {notePendingSpawn} = require('spawnCounts');

const RENEW_ROLES = new Set(['hauler', 'shuttle', 'stationaryHarvester', 'upgrader', 'hubManager']);
const {assessSourceHaulBacklog, hubManagerNeedsBiggerBody} = require('bodyEconomic');

function shuttleNeedsRenew(creep) {
    if (creep.memory.role !== 'shuttle' || !creep.memory.assignment) return false;
    const source = Game.getObjectById(creep.memory.assignment);
    if (!source) return false;
    const backlog = assessSourceHaulBacklog(source, creep.room);
    return backlog.haulUrgent;
}

function determineEnergyOrder(room) {
    // Room.hub is the stored bunker only. Searching here re-ran ensureCoreHub
    // every consume in rooms with no plan (~50 CPU, billed as spawn).
    if (!room.hub || room.hub.x == null) return false;
    if (spawnState.energyOrder[room.name] && spawnState.orderStored[room.name] + 750 >= Game.time) return true;

    const sourceExtIds = new Set();
    for (const source of room.sources) {
        for (const s of source.pos.findInRange(room.extensions, 2)) {
            sourceExtIds.add(s.id);
        }
    }

    const byHub = (a, b) => a.pos.getRangeTo(room.hub) - b.pos.getRangeTo(room.hub);
    const sourceExts = room.extensions.filter(s => sourceExtIds.has(s.id)).sort(byHub);
    const otherExts = room.extensions.filter(s => !sourceExtIds.has(s.id)).sort(byHub);
    const spawns = room.spawns.slice().sort(byHub);

    spawnState.energyOrder[room.name] = JSON.stringify(sourceExts.concat(otherExts, spawns));
    spawnState.orderStored[room.name] = Game.time;
    return true;
}

function updateRoomAndGlobalQueue(room, building) {
    if (!CREEP_QUEUES[room.name]) CREEP_QUEUES[room.name] = {};
    if (!CREEP_QUEUES["global"]) CREEP_QUEUES["global"] = {};

    const cacheKey = queueCacheKey(building.role, building.destination, building.other, building.misc, building.operation, building.assignment);

    if (CREEP_QUEUES["global"][cacheKey] && building.global) {
        delete CREEP_QUEUES["global"][cacheKey];
    }
    if (CREEP_QUEUES[room.name][cacheKey]) {
        delete CREEP_QUEUES[room.name][cacheKey];
    }
}

function creepHasBoost(creep) {
    const body = creep.body;
    for (let i = 0; i < body.length; i++) {
        if (body[i].boost) return true;
    }
    return false;
}

function renewNearbyCreepIfNeeded(room, availableSpawn) {
    const renewInfo = room.energyInfo;
    const renewTrend = (renewInfo && renewInfo.trend) || 0;
    // Harvesters are the base income engine for the room (link-fed sources). Renew them more
    // aggressively than other economy creeps even in marginal state 1, because extending a
    // productive harvester directly increases net energy gain and avoids expensive full respawns
    // (especially the large 1450 bodies). Cost is still tracked and will influence spareIncome.
    const energyState = usableEnergyState(room);
    if (!energyState) return;
    const strict = energyState < 2 || renewTrend < -3;

    const creeps = room.myCreeps;
    let creepToRenew = null;
    let lowestTtl = Infinity;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const role = c.memory && c.memory.role;
        if (!RENEW_ROLES.has(role)) continue;
        // A surplus RCL8 body is one creep. Once the room is no longer spending
        // on GCL, let it expire instead of renewing a 15-WORK drain.
        if (role === 'upgrader' && c.getActiveBodyparts(WORK) > 2 && rcl8SurplusUpgradeWork(room) <= 1) continue;
        if (creepHasBoost(c) || !c.pos.isNearTo(availableSpawn) || c.ticksToLive >= CREEP_LIFE_TIME) continue;
        if (role === 'hubManager' && hubManagerNeedsBiggerBody(c)) continue;
        if (strict && role !== 'stationaryHarvester' && role !== 'hubManager' && !shuttleNeedsRenew(c)) continue;
        if (c.ticksToLive < lowestTtl) {
            lowestTtl = c.ticksToLive;
            creepToRenew = c;
        }
    }
    if (!creepToRenew) return;

    const before = availableSpawn.store[RESOURCE_ENERGY] || 0;
    if (availableSpawn.renewCreep(creepToRenew) === OK) {
        const after = availableSpawn.store[RESOURCE_ENERGY] || 0;
        const cost = before - after;
        if (cost > 0) {
            if (global.bumpEnergyExpense) global.bumpEnergyExpense('renewal', room.name, cost);
        }
    }
}

function preReserveBoostLab(room, creepName, neededBoosts, body, role, misc, operation) {
    const reservations = [];
    const reservedParts = new Set();

    if (neededBoosts && neededBoosts.boost && neededBoosts.boostPart) {
        const partCount = body.filter(p => p === neededBoosts.boostPart).length;
        if (partCount) {
            reservations.push({boost: neededBoosts.boost, amount: partCount * LAB_BOOST_MINERAL});
            reservedParts.add(neededBoosts.boostPart);
        }
    }
    if (neededBoosts && neededBoosts.toughBoost) {
        const partCount = body.filter(p => p === TOUGH).length;
        if (partCount) {
            reservations.push({boost: neededBoosts.toughBoost, amount: partCount * LAB_BOOST_MINERAL});
            reservedParts.add(TOUGH);
        }
    }
    if (neededBoosts && neededBoosts.moveBoost) {
        const partCount = body.filter(p => p === MOVE).length;
        if (partCount) {
            reservations.push({boost: neededBoosts.moveBoost, amount: partCount * LAB_BOOST_MINERAL});
            reservedParts.add(MOVE);
        }
    }

    if (misc && misc.boosts) {
        const pendingByResource = {};
        for (const r of reservations) pendingByResource[r.boost] = (pendingByResource[r.boost] || 0) + r.amount;

        for (const bodyPart of misc.boosts) {
            if (reservedParts.has(bodyPart)) continue;
            const partCount = body.filter(p => p === bodyPart).length;
            if (!partCount) continue;
            const boostType = resolveBoostType(role, bodyPart);
            if (!boostType) continue;
            const tiers = BOOST_USE[boostType];
            if (!tiers) continue;
            const amount = partCount * LAB_BOOST_MINERAL;
            let chosen = null;
            for (const tier of tiers) {
                if (warehouseAmount(room, tier) >= amount + (pendingByResource[tier] || 0)) {
                    chosen = tier;
                    break;
                }
            }
            if (chosen) {
                reservations.push({boost: chosen, amount});
                reservedParts.add(bodyPart);
                pendingByResource[chosen] = (pendingByResource[chosen] || 0) + amount;
            }
        }
    }

    if (!reservations.length) return;

    const wave = (misc && misc.waitFor > 1) ? misc.waitFor : 1;
    const plan = require('module.reactionPlan');
    const combat = plan.isCombatClaim(role, operation);
    const usedLabs = new Set();
    for (const reservation of reservations) {
        const need = wave > 1 ? reservation.amount * wave : reservation.amount;
        const lab = (typeof pickBoostLab === 'function')
            ? pickBoostLab(room, reservation.boost, usedLabs, {combat: combat, wave: wave > 1, amount: need})
            : _.find(room.labs, s =>
                !usedLabs.has(s.id) &&
                s.isActive() &&
                !(typeof hubLabIdSet === 'function' && hubLabIdSet(room).has(s.id)) &&
                !s.memory.itemNeeded &&
                (!s.memory.neededBoost || s.memory.neededBoost === reservation.boost)
            );
        if (!lab) continue;
        const mem = lab.memory;
        const already = !!(mem.preReservedFor && mem.preReservedFor.indexOf(creepName) >= 0);
        let liveWave = false;
        if (mem.preReservedFor) {
            for (let i = 0; i < mem.preReservedFor.length; i++) {
                const name = mem.preReservedFor[i];
                if (name && (Game.creeps[name] || (Memory.creeps && Memory.creeps[name]))) {
                    liveWave = true;
                    break;
                }
            }
        }
        const next = plan.applyBoostClaim({
            neededBoost: mem.neededBoost,
            amount: mem.amount,
            combat: mem.combat,
            boostUntil: mem.boostUntil,
            requested: mem.requested,
            preReservedFor: mem.preReservedFor,
            requestors: mem.requestors,
            liveWave: liveWave,
        }, {
            boost: reservation.boost,
            amount: need,
            combat: combat,
            wave: wave > 1,
            names: [creepName],
            alreadyReserved: already,
        }, Game.time);
        if (!next) continue;
        usedLabs.add(lab.id);
        const cap = (lab.store.getCapacity && lab.store.getCapacity(reservation.boost)) || 3000;
        // Owner write: same record shape and hub pause as writeBoostClaim.
        require('module.boostClaim').writeClaim(mem, next, cap);
    }
}

function isMySpawn(s) {
    if (!s || s.structureType !== STRUCTURE_SPAWN) return false;
    if (s.safeIsMy) return s.safeIsMy();
    try {
        return !!s.my;
    } catch (e) {
        return false;
    }
}

function isWaveCreepMemory(memory, wave) {
    if (!memory || !wave) return false;
    if (!isWaitForLongbowWave({role: memory.role, misc: memory.misc})) return false;
    if (wave.destination && memory.destination !== wave.destination) return false;
    if ((wave.operation || '') !== (memory.operation || '')) return false;
    return true;
}

function reservationAllowed(room, waveStarted) {
    // A waitFor wave already on the pad keeps a spawn even in state 0 so the
    // remaining bodies can pop as energy trickles in. Fresh waves still wait.
    if (usableEnergyState(room) < 1 && !waveStarted) return false;
    if (!getCreepCount(room, 'stationaryHarvester')) return false;
    if (room.storage && !getCreepCount(room, 'hauler')) return false;
    return true;
}

const WAVE_FALLBACK_ROLES = new Set(['hauler', 'stationaryHarvester', 'shuttle']);
const ENERGY_HOLD_ROLES = new Set(['SKAttacker']);
const ENERGY_HOLD_FALLBACK = new Set(['stationaryHarvester', 'hauler', 'shuttle', 'defender']);
// Economy, remote, and utility. Military and the deferred lab/reserve bodies stay.
const SHRINK_ROLES = new Set([
    'drone', 'stationaryHarvester', 'hauler', 'shuttle', 'preHauler',
    'remoteHauler', 'remoteHarvester', 'remoteBuilder', 'roadBuilder',
    'upgrader', 'hubManager', 'fastFiller', 'mineralHarvester', 'defender',
]);

function energyHoldFallback(item, room) {
    if (ENERGY_HOLD_FALLBACK.has(item.role)) return true;
    // Next-door miners used to starve behind the 4100 hold. Far remotes wait.
    if (item.role === 'remoteHarvester' && room && item.destination) {
        return remoteMining.isExitNeighbor(room.name, item.destination);
    }
    return false;
}

function idleReserveCount(room, availableCount, owned, demand, busyWave, waitFor, waveStarted) {
    const cap = maxMilitaryReserve(owned, waitFor);
    let idleCap = Math.min(cap, demand) - busyWave;
    if (idleCap < 0) idleCap = 0;
    const energyState = usableEnergyState(room);
    // A waitFor-4 already on the pad keeps both spawns even in state 1.
    // One lock serializes 4 × 150 ticks and the first body hits the boost floor.
    const dualQuad = waitFor >= 4 && (energyState >= 2 || waveStarted);
    if (energyState < 2 && !dualQuad) idleCap = Math.min(idleCap, 1);
    const leaveOneFree = owned >= 2 && !dualQuad;
    if (leaveOneFree) {
        idleCap = Math.min(idleCap, Math.max(0, availableCount - 1));
    } else {
        idleCap = Math.min(idleCap, availableCount);
    }
    return idleCap;
}

// Every successful renewCreep is stamped on the one spawn it used, with the
// creep it renewed. ids is this tick, prev is last tick.
const renewIntents = {tick: -1, ids: Object.create(null), prev: Object.create(null)};

function renewBook() {
    const now = Game.time;
    if (renewIntents.tick !== now) {
        renewIntents.prev = renewIntents.tick === now - 1 ? renewIntents.ids : Object.create(null);
        renewIntents.tick = now;
        renewIntents.ids = Object.create(null);
    }
    return renewIntents;
}

function noteRenewIntent(spawn, target) {
    if (!spawn || !spawn.id || typeof Game === 'undefined') return;
    renewBook().ids[spawn.id] = (target && target.id) || true;
}

/** Stamp every successful renewCreep, whoever issued it (hub, squad, spawn fallback). */
function installRenewIntentHook() {
    if (typeof StructureSpawn === 'undefined' || !StructureSpawn.prototype) return false;
    const proto = StructureSpawn.prototype;
    if (proto._renewIntentHook) return true;
    const orig = proto.renewCreep;
    if (typeof orig !== 'function') return false;
    proto.renewCreep = function (target) {
        const rc = orig.call(this, target);
        if (rc === OK) noteRenewIntent(this, target);
        return rc;
    };
    proto._renewIntentHook = true;
    return true;
}

installRenewIntentHook();

/**
 * A spawn is held for a renew that is actually happening on it:
 * - a renewCreep already landed on it this tick (colony creeps run before
 *   spawning; spawnCreep would overwrite that intent), or
 * - it renewed a creep last tick and that creep is still next to it and still
 *   asking (military creeps run after spawning, so their renew is one tick
 *   behind).
 * The old test held every spawn next to any creep flagged needsRenewal. That
 * flag is sticky: a hub manager busy feeding the controller, or a boosted
 * squad body that skips its renew, kept it with no renew issued. The hub seat
 * touches all three spawns in every room, so one stale flag idled the whole
 * room with a full bank. Now a hold needs a real renew and covers one spawn.
 */
function spawnHeldByRenewer(spawn) {
    if (!spawn || !spawn.id || typeof Game === 'undefined') return false;
    const book = renewBook();
    if (book.ids[spawn.id]) return true;
    const who = book.prev[spawn.id];
    if (typeof who !== 'string') return false;
    const creep = Game.getObjectById(who);
    return !!(creep && creep.memory && creep.memory.needsRenewal && creep.pos && creep.pos.isNearTo(spawn));
}

function queueBodyCost(body) {
    return global.UNIT_COST ? global.UNIT_COST(body) : 0;
}

// Last tick a room ran BodyGenerator inside shrinkStalledBody. Later spawns in
// the same tick reuse that result instead of regenerating the same bodies.
const shrinkGenTick = Object.create(null);

function skEnergyHold(queue, energyLeft) {
    if (!queue || !queue.length) return false;
    for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (!item || item.role !== 'SKAttacker' || !item.body) continue;
        if (queueBodyCost(item.body) > energyLeft) return true;
    }
    return false;
}

/**
 * The head has cost more than the bank for several ticks and the bank is
 * not rising. Rebuild a useful body that fits, instead of leaving every
 * spawn idle behind a 2500-energy queue.
 */
function shrinkStalledBody(room, queue, energyLeft, energyCapacity, spawned) {
    if (!room || !queue || !queue.length) return null;
    const reboot = recoverySpawnEnergy(room);
    if (energyLeft < reboot) {
        return null;
    }
    const hold = skEnergyHold(queue, energyLeft);
    let head = null;
    for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (!item || !item.body || !item.body.length || item.wave || item.military || item.operation) continue;
        if (!SHRINK_ROLES.has(item.role)) continue;
        if (hold && !ENERGY_HOLD_FALLBACK.has(item.role)) continue;
        const left = (item.remaining || 1) - (spawned[item.cacheKey] || 0);
        if (left <= 0) continue;
        const cost = queueBodyCost(item.body);
        if (cost > energyCapacity || cost <= energyLeft) continue;
        head = item;
        break;
    }
    if (!head) {
        room._spawnStall = undefined;
        return null;
    }
    const cost = queueBodyCost(head.body);
    let stall = room._spawnStall;
    if (!stall || stall.key !== head.cacheKey || stall.cost !== cost) {
        room._spawnStall = {key: head.cacheKey, cost: cost, since: Game.time, energy: energyLeft};
        return null;
    }
    if (energyLeft > stall.energy + 50) {
        stall.energy = energyLeft;
        stall.since = Game.time;
        return null;
    }
    if (Game.time - stall.since < SPAWN_STALL_TICKS) return null;

    const budget = Math.floor(energyLeft / 50) * 50;
    if (budget < reboot) return null;
    if (shrinkGenTick[room.name] === Game.time) return null;
    shrinkGenTick[room.name] = Game.time;
    let attempts = 0;
    for (let i = 0; i < queue.length && attempts < 3; i++) {
        const item = queue[i];
        if (!item || !SHRINK_ROLES.has(item.role) || item.wave || item.military || item.operation) continue;
        if (hold && !ENERGY_HOLD_FALLBACK.has(item.role)) continue;
        const left = (item.remaining || 1) - (spawned[item.cacheKey] || 0);
        if (left <= 0) continue;
        const itemCost = queueBodyCost(item.body);
        if (itemCost <= energyLeft || itemCost > energyCapacity) continue;
        attempts++;
        const info = Object.assign({}, item, {
            other: Object.assign({}, item.other, {spawnBudget: budget}),
        });
        let generated;
        try {
            generated = new BodyGenerator(room.level, item.role, room, info).generateBody();
        } catch (e) {
            generated = null;
        }
        if (!generated || !generated.body || !generated.body.length) continue;
        const nextCost = queueBodyCost(generated.body);
        if (nextCost > energyLeft || nextCost < reboot) continue;
        return {item: Object.assign({}, item, {body: generated.body}), cost: nextCost};
    }
    // Every candidate failed to generate. Wait one stall window before retrying
    // so BodyGenerator does not run on every tick for every free spawn.
    if (attempts > 0) stall.since = Game.time;
    return null;
}

// Per-tick memo for the stationary harvester count, keyed by room name. The
// shuttle gate runs once per queue pass per spawn. The memo lives in module
// scope so Room objects get no extra properties. The earlier room-property
// variant (room._hvCount) is not used here; it was part of the rolled-back
// change and is not present in this file.
const hvCountMemo = {tick: -1, counts: Object.create(null)};

function harvesterCountCached(room) {
    if (hvCountMemo.tick !== Game.time) {
        hvCountMemo.tick = Game.time;
        hvCountMemo.counts = Object.create(null);
    }
    const memo = hvCountMemo.counts;
    if (memo[room.name] === undefined) {
        memo[room.name] = getCreepCount(room, 'stationaryHarvester');
    }
    return memo[room.name];
}

// A shuttle is only useful when there is energy to haul. When harvesters do
// not yet cover every source, still allow the shuttle if an existing room
// container already holds usable energy. Bounded to room.containers, no
// broad search.
const SHUTTLE_MIN_HAUL_ENERGY = 100;

function shuttleHasHaulableEnergy(room) {
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (!c || !c.store) continue;
        if ((c.store.energy || 0) >= SHUTTLE_MIN_HAUL_ENERGY) return true;
    }
    return false;
}

function pickQueueItem(queue, energyLeft, energyCapacity, opts) {
    const {only, excludeKey, spawned, fallbackRoles, failed} = opts;
    let waitingOnEnergy = false;
    let holdForEnergy = false;
    for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (!item || !item.role || !item.body || !item.body.length) continue;
        // Failed spawnCreep this tick: the next item gets the spawn.
        if (failed && failed.has(item)) continue;
        if (fallbackRoles && !WAVE_FALLBACK_ROLES.has(item.role)) continue;
        if (only && item.cacheKey !== only.cacheKey) continue;
        if (excludeKey && item.wave && item.cacheKey === excludeKey) continue;
        if (item.role === 'hubManager' && opts.room) {
            if (getCreepCount(opts.room, 'hubManager')) continue;
            if (opts.spawn && !hubSlotSpawnDirection(opts.spawn, opts.room)) continue;
        }
        // Stale shuttle queue entries outlive dead harvesters, and a cheap
        // shuttle body wins the energy skip over a 5W harvester.
        // Re-checked for the E2N27 assignment bug and kept: this gate is
        // per-source harvester coverage, not the pad lookup. A shuttle whose
        // pad is missing or empty is re-pointed in role.shuttle.js pickup()
        // (findFallbackContainer); it must not be spawned ahead of the
        // harvesters that fill those pads.
        if (item.role === 'shuttle' && opts.room) {
            const sources = opts.room.sources || [];
            const needed = sources.length;
            if (!needed) continue;
            if (harvesterCountCached(opts.room) < needed && !shuttleHasHaulableEnergy(opts.room)) continue;
        }
        const left = (item.remaining || 1) - (spawned[item.cacheKey] || 0);
        if (left <= 0) continue;

        const cost = global.UNIT_COST(item.body);
        if (cost > energyCapacity) continue;
        if (opts.skip && opts.skip(item)) continue;
        if (cost > energyLeft) {
            if (only && !fallbackRoles) {
                waitingOnEnergy = true;
                break;
            }
            // SKAttacker is the 4410 keeper guard. Hold at every energy state so cheap remotes
            // cannot drain the pad. Notify eN includes batteries; usableState
            // 0/1 rooms with assigned SK never reached the guard cost and sat ska0/skn12.
            // Local SH/hauler/shuttle/defender and next-door miners still spawn.
            if (ENERGY_HOLD_ROLES.has(item.role) && opts.room) {
                holdForEnergy = true;
                waitingOnEnergy = true;
                continue;
            }
            continue;
        }
        if (holdForEnergy && !energyHoldFallback(item, opts.room)) continue;
        return {item, cost, waitingOnEnergy: false};
    }
    return {item: null, cost: 0, waitingOnEnergy};
}

function displayWaveHud(room, text) {
    if (!text || !Memory.showSpawnQueue) return;
    room.visual.text(text, 35.2, 0.15, {
        color: '#ffcc66',
        align: 'left',
        font: '0.45 Tahoma'
    });
}

function spawnQueuedCreep(room, availableSpawn, queuedBuild, body) {
    const {
        role, operation, assignedSource, destination, other,
        military, misc, neededBoosts, assignment
    } = queuedBuild;

    const combatRole = typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(role);
    if (combatRole && (military || operation)) {
        if (!idleMilitary) idleMilitary = require('spawnIdleMilitary');
        const reused = idleMilitary.claim(availableSpawn.room, queuedBuild, body);
        if (reused) {
            if (typeof log !== 'undefined' && log.d) {
                log.d(availableSpawn.room.name + ' reused ' + reused.name + ' as ' + role);
            }
            // No egg and no energy spent. The spawn stays free for the next item.
            return REASSIGNED;
        }
    } else {
        // An idle economy body that already matches is cheaper than a 3-tick-per-part egg.
        try {
            if (tryReassignIdle(availableSpawn.room || room, queuedBuild, body)) return REASSIGNED;
        } catch (e) {
            if (typeof log !== 'undefined' && log.e) {
                log.e('idle reuse ' + ((room && room.name) || '') + ': ' + (e && e.message || e));
            }
        }
    }

    const name = generateCreepName(role, room.level);

    let energyStructures;
    const spawnRoom = availableSpawn.room;
    if (spawnState.energyOrder[spawnRoom.name]) {
        if (spawnRoom._energyOrderTick === Game.time && spawnRoom._energyOrderStructs !== undefined) {
            energyStructures = spawnRoom._energyOrderStructs;
        } else {
            try {
                const parsed = JSON.parse(spawnState.energyOrder[spawnRoom.name]);
                energyStructures = parsed.map(s => Game.getObjectById(s.id)).filter(s => s);
                if (!energyStructures.length) energyStructures = undefined;
            } catch (e) {
                energyStructures = undefined;
            }
            spawnRoom._energyOrderTick = Game.time;
            spawnRoom._energyOrderStructs = energyStructures;
        }
    }

    let moveParts = 0, attackParts = 0, healParts = 0, claimParts = 0;
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        if (p === MOVE) moveParts++;
        else if (p === ATTACK || p === RANGED_ATTACK) attackParts++;
        else if (p === HEAL) healParts++;
        else if (p === CLAIM) claimParts++;
    }

    let miscMem = misc;
    if (misc && misc.waitFor > 1) {
        miscMem = Object.assign({}, misc, {formColony: availableSpawn.room.name});
    }

    const bodyCost = global.UNIT_COST ? global.UNIT_COST(body) : 0;
    const spawnOpts = {
        memory: {
            role,
            colony: availableSpawn.room.name,
            assignedSource,
            destination,
            other,
            military,
            operation,
            misc: miscMem,
            neededBoosts,
            canTow: moveParts >= 2 && !attackParts && !healParts && !claimParts,
            assignment,
            harassOwner: other && other.harassOwner ? other.harassOwner : undefined,
            _ec: bodyCost > 0 ? bodyCost : undefined,
            _eb: bodyCost > 0 && typeof Game !== 'undefined' ? Game.time : undefined,
            // CLAIM lives 600 ticks. The write-off reads this instead of 1500.
            _el: bodyCost > 0 && claimParts > 0
                ? (typeof CREEP_CLAIM_LIFE_TIME === 'number' ? CREEP_CLAIM_LIFE_TIME : 600)
                : undefined,
        }
    };
    if (neededBoosts) {
        require('module.boostLifecycle').open({name: name, memory: spawnOpts.memory}, {neededBoosts: neededBoosts});
    }
    if (energyStructures) spawnOpts.energyStructures = energyStructures;
    const dirs = spawnDirectionsForRole(availableSpawn, availableSpawn.room, role);
    if (role === 'hubManager') {
        if (!dirs || !dirs.length) return ERR_INVALID_ARGS;
        spawnOpts.directions = dirs;
    } else if (dirs && dirs.length) {
        spawnOpts.directions = dirs;
    }

    let spawnResult = availableSpawn.spawnCreep(body, name, spawnOpts);

    if (spawnResult === ERR_NOT_ENOUGH_ENERGY && energyStructures) {
        spawnState.energyOrder[availableSpawn.room.name] = undefined;
        delete spawnOpts.energyStructures;
        spawnResult = availableSpawn.spawnCreep(body, name, spawnOpts);
    }

    if (spawnResult === OK) {
        notePendingSpawn(name, spawnOpts.memory, body, availableSpawn.room.name);
        const cost = bodyCost;
        if (cost > 0 && global.bumpEnergyExpense) {
            const mil = !!(military || (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(role)));
            global.bumpEnergyExpense(mil ? 'military' : 'spawn', availableSpawn.room.name, cost);
            if (global.noteEnergySpawn) global.noteEnergySpawn(role, availableSpawn.room.name, cost, mil);
        }
        if (cost > 0 && typeof noteRemoteSpawn === 'function') {
            noteRemoteSpawn(spawnOpts.memory, cost);
        }
        if (neededBoosts || (misc && misc.boosts)) {
            preReserveBoostLab(availableSpawn.room, name, neededBoosts, body, role, misc, operation);
        }
        spawnState.noteContestBody(availableSpawn.room.name, role, operation, destination);
        spawnState.lastBuilt[availableSpawn.room.name] = Game.time;
        if (!queuedBuild.operation) log.d(`${availableSpawn.room.name} Spawning a ${role}`);
        return OK;
    }
    if (spawnResult === ERR_NOT_ENOUGH_ENERGY) {
        spawnState.energyOrder[availableSpawn.room.name] = undefined;
    } else {
        log.d(`Spawn error in ${availableSpawn.room.name} code ${spawnResult}. Name - ${name}`);
    }
    return spawnResult;
}

const STARTED = 'started';
const REUSED = 'reused';
/** Failure notes older than this are dropped when the next one is written. */
const SPAWN_FAIL_KEEP = 5000;

/**
 * spawnCreep failed for a reason other than energy. log.d never reaches the
 * error feed, so the last failure per room is kept where a memory read finds
 * it: Memory._spawnFail[room] = {t, role, op, code, n}.
 */
function noteSpawnFailure(room, item, code) {
    if (typeof Memory === 'undefined' || !Memory || !room || !room.name || !item) return;
    const book = Memory._spawnFail || (Memory._spawnFail = {});
    const prev = book[room.name];
    const same = prev && prev.role === item.role && prev.code === code && Game.time - prev.t <= 10;
    book[room.name] = {
        t: Game.time, role: item.role, op: item.operation || undefined, code,
        n: same ? (prev.n || 1) + 1 : 1,
    };
    for (const name in book) {
        if (!book[name] || Game.time - book[name].t > SPAWN_FAIL_KEEP) delete book[name];
    }
}

function processBuildQueue(room) {
    const queue = getQueue(room);
    if (!room.level) return;

    const wave = pickActiveWave(queue);
    const formingWave = !!(wave && wave.remaining > 0);
    if (!formingWave && !_.size(queue)) return;

    const currentTick = Game.time;
    // Early rooms and collapsed recoveries need the spawn every time it is
    // free; 5-tick idle between 12-tick eggs is a large tax.
    const earlyRush = isColonyEarlyRush(room);
    const recovery = roomInSpawnRecovery(room);
    // Remote defense is never throttled: a queued borderPatrol skips the 5-tick gap.
    // 10a has no noteBuildQueue/noteDojoSpawn (those live on the #89 line only).
    const defenseQueued = queue.some(i => !!i && (i.operation === 'borderPatrol' || i.operation === 'homeDefense' || i.operation === 'rebuild' || i.operation === 'preTerm'));
    if (!formingWave && !earlyRush && !recovery && !defenseQueued && !spawnState.throttleReady(spawnState.buildTick, room.name, 5)) return;
    spawnState.buildTick[room.name] = currentTick;

    const totalSpawns = room.spawns || [];
    const owned = ownedSpawnCount(room);

    // Creeps run before spawning, so an adjacent renewer already issued
    // renewCreep this tick. Skip that spawn so spawnCreep does not overwrite it.
    // Do not reserve a spawn for a renewer still walking — finishing the wave
    // is the TTL win; they top off after the last body pops.
    let availableSpawns = totalSpawns.filter(s => isMySpawn(s) && !s.spawning && !spawnHeldByRenewer(s));

    const waitFor = (wave && wave.misc && wave.misc.waitFor) || 0;
    const needed = (wave && (wave.numberNeeded || waitFor)) || 0;
    let busyWave = 0;
    if (wave) {
        for (let i = 0; i < totalSpawns.length; i++) {
            const spawning = totalSpawns[i].spawning;
            if (!spawning) continue;
            const creep = Game.creeps[spawning.name];
            if (creep && isWaveCreepMemory(creep.memory, wave)) busyWave++;
        }
    }
    const waveStarted = !!(wave && ((needed && wave.remaining < needed) || busyWave));
    const canReserve = formingWave && reservationAllowed(room, waveStarted);
    const demand = canReserve ? waveSpawnDemand(waitFor) : 0;
    let reserveCount = canReserve
        ? idleReserveCount(room, availableSpawns.length, owned, demand, busyWave, waitFor, waveStarted)
        : 0;

    let offGate = null;
    try {
        offGate = require('offensiveGate');
    } catch (e) {
        offGate = null;
    }
    let offBusy = offGate ? offGate.offensiveSpawnBusy(room) : 0;
    const offBlocked = offGate ? offGate.roomBlocked(room, wave) : false;
    const skipOffensive = (item) => {
        if (!offGate || !item) return false;
        if (!offGate.isOffensiveRequest(item)) return false;
        if (offBusy >= offGate.SPAWN_CAP) return true;
        // Each body uses its own floor. A harass request does not borrow
        // the siege wave's mid-buffer pass.
        if (offGate.roomBlocked(room, item)) return true;
        return false;
    };
    if (offGate && wave && offGate.isOffensiveRequest(wave)) {
        if (offBlocked) reserveCount = 0;
        else reserveCount = Math.min(reserveCount, Math.max(0, offGate.SPAWN_CAP - offBusy));
    }

    const reservedSpawns = availableSpawns.slice(0, reserveCount);
    const freeSpawns = availableSpawns.slice(reserveCount);

    let energyLeft = room.energyAvailable;
    const energyCapacity = room.energyCapacityAvailable;
    const spawned = {};
    let waveEnergyWait = false;

    // consume: STARTED (egg on this spawn), REUSED (an idle body took the queue
    // slot; the spawn is still free), or false (spawnCreep failed this tick).
    const consume = (spawn, item, cost) => {
        determineEnergyOrder(room);
        const result = spawnQueuedCreep(room, spawn, item, item.body);
        if (result !== OK && result !== REASSIGNED) {
            if (result === ERR_NOT_ENOUGH_ENERGY) energyLeft = Math.min(energyLeft, room.energyAvailable);
            else noteSpawnFailure(room, item, result);
            return false;
        }
        // Reassignment spends no spawn energy. The queue slot is still filled.
        if (result === OK) energyLeft = Math.max(0, energyLeft - cost);
        if (offGate && offGate.isOffensiveRequest(item)) offBusy++;
        spawned[item.cacheKey] = (spawned[item.cacheKey] || 0) + 1;
        const left = (item.remaining || 1) - spawned[item.cacheKey];
        if (left <= 0) {
            if (item.cacheKey) clearQueueEntry(item.cacheKey);
            else updateRoomAndGlobalQueue(room, item);
        }
        return result === OK ? STARTED : REUSED;
    };

    // Queue invariant: a free spawn walks the queue in priority order until one
    // item actually starts. An item that fails is skipped for the rest of the
    // tick, so one bad head cannot hold every spawn while the bank is full and
    // harvesters, haulers, and defenders wait behind it. Each pass either
    // starts an egg, retires an item (failed or its slot is filled), or stops,
    // so the walk is bounded by the queue length.
    const failed = new Set();
    const fillSpawn = (spawn, opts) => {
        let attempted = false;
        let waitingOnEnergy = false;
        for (let pass = 0; pass <= queue.length; pass++) {
            const pick = pickQueueItem(queue, energyLeft, energyCapacity, Object.assign({
                spawned, spawn, room, skip: skipOffensive, failed,
            }, opts));
            if (!pick.item) {
                waitingOnEnergy = !!pick.waitingOnEnergy;
                break;
            }
            if (opts.clearStall) room._spawnStall = undefined;
            const result = consume(spawn, pick.item, pick.cost);
            if (result === STARTED) return {started: true, attempted: true, waitingOnEnergy: false};
            if (result !== REUSED) {
                attempted = true;
                failed.add(pick.item);
            }
        }
        return {started: false, attempted, waitingOnEnergy};
    };

    const spawnWaveFallback = (spawn) => {
        const res = fillSpawn(spawn, {excludeKey: wave.cacheKey, fallbackRoles: true});
        if (!res.started) renewNearbyCreepIfNeeded(room, spawn);
    };

    for (let i = 0; i < reservedSpawns.length; i++) {
        const res = fillSpawn(reservedSpawns[i], {only: wave});
        if (res.started) continue;
        if (res.attempted || res.waitingOnEnergy) {
            waveEnergyWait = true;
            spawnWaveFallback(reservedSpawns[i]);
            continue;
        }
        freeSpawns.push(reservedSpawns[i]);
    }

    for (let i = 0; i < freeSpawns.length; i++) {
        const excludeKey = reserveCount > 0 && wave ? wave.cacheKey : undefined;
        const res = fillSpawn(freeSpawns[i], {excludeKey, clearStall: true});
        if (res.started) continue;
        const shrunk = shrinkStalledBody(room, queue, energyLeft, energyCapacity, spawned);
        if (!shrunk || consume(freeSpawns[i], shrunk.item, shrunk.cost) !== STARTED) {
            renewNearbyCreepIfNeeded(room, freeSpawns[i]);
        }
    }

    if (formingWave) {
        const left = Math.max(0, (wave.remaining || 0) - (spawned[wave.cacheKey] || 0));
        const lock = reserveCount + busyWave;
        const bits = [`Wave ${wave.role} ${left}/${wave.numberNeeded || wave.misc.waitFor}`];
        bits.push(`lock ${lock}/${maxMilitaryReserve(owned, waitFor)}`);
        if (waveEnergyWait) bits.push('⚡wait');
        if (!canReserve) bits.push('no-lock');
        const hud = bits.join('  |  ');
        spawnState.waveHud[room.name] = hud;
        displayWaveHud(room, hud);
    } else if (spawnState.waveHud[room.name]) {
        spawnState.waveHud[room.name] = undefined;
    }
}

module.exports = {
    processBuildQueue,
    // Harness hooks.
    pickQueueItem,
    spawnHeldByRenewer,
    noteRenewIntent,
    installRenewIntentHook,
};
