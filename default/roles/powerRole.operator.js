/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

/**
 * Created by Bob on 7/12/2017.
 *
 * Specialties (memory.specialty):
 *   eco        — stationed: power spawn first, launch spawns second, regen leftover.
 *   lab        — roam producing rooms and OPERATE_LAB.
 *   factory    — roam factories whose level matches memory.factoryLevel.
 *   generalist — legacy mixed kit; stationed like eco, no new factory upgrades.
 *
 * GPL stations the first eco on a power spawn (OPERATE_POWER) before minting
 * more. processPower runs in every room whose stationed eco has OPERATE_POWER.
 * Then one operator per launch room.
 *
 * OPERATE_TOWER follows the live threat (3+ always, 2 unless the invaders
 * are a low-risk cleanup). A player fight keeps ops on the creep and does
 * not spend them on OPERATE_POWER. Idle, threatened, or badly hurt operators
 * stand on an interior rampart.
 */

const {
    SPECIALTY_ECO,
    SPECIALTY_LAB,
    SPECIALTY_FACTORY,
    SPECIALTY_GENERALIST,
    isEcoCover,
    getSparePowerLevels,
    getLowestMyOperator,
    needMoreEcoOperators,
    needMoreLabOperators,
    getStationCoverage,
    isStationCoverageRoom,
    isProcessCandidate,
    getPowerProcessRoomNames,
    hasPowerOperator,
    SPAWN_READY_LEVEL,
} = require('powerSpec');
const {
    shouldDepositOps, opsDepositAmount, shouldGenerateOps,
    threatDefense, operateTowerFires, operateSpawnFires, operatePowerFires,
    operatorHoldsRampart, opsWithdrawAmount,
    operateStorageFires, operateTerminalFires, operateFactoryFires,
    operateLabFires, operateControllerFires, controllerUpgradeBlocked,
} = require('powerPlan');

const SOURCE_REFRESH = 40;
const LAB_REFRESH = 80;
const FACTORY_REFRESH = 80;
const SPAWN_REFRESH = 200;
const POWER_REFRESH = 200;

const ECO_PLAN = [
    {power: PWR_GENERATE_OPS, max: 5},
    {power: PWR_REGEN_SOURCE, max: 5},
    {power: PWR_OPERATE_SPAWN, max: 5},
    {power: PWR_OPERATE_POWER, max: 5},
    {power: PWR_OPERATE_EXTENSION, max: 5},
    {power: PWR_OPERATE_TOWER, max: 1},
    {power: PWR_FORTIFY, max: 2},
    {power: PWR_OPERATE_CONTROLLER, max: 1},
];

const LAB_PLAN = [
    {power: PWR_GENERATE_OPS, max: 5},
    {power: PWR_OPERATE_LAB, max: 5},
    {power: PWR_OPERATE_TOWER, max: 1},
    {power: PWR_OPERATE_EXTENSION, max: 4},
    {power: PWR_OPERATE_TERMINAL, max: 5},
    {power: PWR_OPERATE_SPAWN, max: 4},
];

const FACTORY_PLAN = [
    {power: PWR_GENERATE_OPS, max: 5},
    {power: PWR_OPERATE_FACTORY, max: 5},
    {power: PWR_OPERATE_TOWER, max: 1},
    {power: PWR_OPERATE_TERMINAL, max: 5},
    {power: PWR_OPERATE_EXTENSION, max: 4},
    {power: PWR_OPERATE_STORAGE, max: 5},
];

const GENERALIST_PLAN = [
    {power: PWR_GENERATE_OPS, max: 5},
    {power: PWR_OPERATE_EXTENSION, max: 4},
    {power: PWR_REGEN_SOURCE, max: 5},
    {power: PWR_OPERATE_TOWER, max: 1},
    {power: PWR_REGEN_MINERAL, max: 3},
    {power: PWR_OPERATE_LAB, max: 5},
    {power: PWR_FORTIFY, max: 2},
    {power: PWR_OPERATE_CONTROLLER, max: 1},
];

function ensureSpecialty(powerCreep) {
    const pending = Memory._powerCreeps && Memory._powerCreeps.pending && Memory._powerCreeps.pending[powerCreep.name];
    if (pending && pending.specialty) {
        powerCreep.memory.specialty = pending.specialty;
        if (pending.factoryLevel) powerCreep.memory.factoryLevel = pending.factoryLevel;
        delete Memory._powerCreeps.pending[powerCreep.name];
        return powerCreep.memory.specialty;
    }
    if (powerCreep.memory.specialty) return powerCreep.memory.specialty;
    powerCreep.memory.specialty = powerCreep.level > 0 ? SPECIALTY_GENERALIST : SPECIALTY_ECO;
    return powerCreep.memory.specialty;
}

function powerEffectTicks(obj, power) {
    if (!obj || !obj.effects || !obj.effects.length) return 0;
    for (let i = 0; i < obj.effects.length; i++) {
        const effect = obj.effects[i];
        if (effect.effect === power || effect.power === power) return effect.ticksRemaining || 0;
    }
    return 0;
}

function isMine(structure) {
    return !!(structure && structure.safeIsMy && structure.safeIsMy());
}

function operatorHungerScore(room) {
    const state = room.energyState || 0;
    const spare = (room.energyInfo && room.energyInfo.spareIncome) || 0;
    const rclPenalty = room.level >= 8 ? 0 : 200;
    const spawns = (room.spawns && room.spawns.length) || 0;
    return state * 1000 + spare + rclPenalty - spawns * 100;
}

function roomsTakenByEco(exceptId) {
    const taken = {};
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my || c.id === exceptId || !c.memory) continue;
        if (!isEcoCover(c)) continue;
        if (c.memory.destinationRoom) taken[c.memory.destinationRoom] = true;
    }
    return taken;
}

function roomsTakenByLab(exceptId) {
    const taken = {};
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my || c.id === exceptId || !c.memory) continue;
        if (c.memory.specialty !== SPECIALTY_LAB) continue;
        if (c.memory.destinationRoom) taken[c.memory.destinationRoom] = true;
    }
    return taken;
}

function pickBestRoom(names, taken, scoreFn) {
    const scoreOf = scoreFn || operatorHungerScore;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (taken[name]) continue;
        const room = Game.rooms[name];
        if (!room || !room.controller || !room.controller.my) continue;
        const score = scoreOf(room);
        if (score < bestScore || (score === bestScore && (!best || name < best))) {
            bestScore = score;
            best = name;
        }
    }
    return best;
}

function processStationScore(room) {
    const state = room.energyState || 0;
    const spare = (room.energyInfo && room.energyInfo.spareIncome) || 0;
    return -(state * 1000 + spare);
}

function processStationTaken(exceptId) {
    const taken = roomsTakenByEco(exceptId);
    const cores = getStationCoverage().process;
    for (let i = 0; i < cores.length; i++) {
        if (taken[cores[i]]) return true;
    }
    return false;
}

function pickEcoRoom(exceptId) {
    const taken = roomsTakenByEco(exceptId);
    const coverage = getStationCoverage();
    if (!processStationTaken(exceptId)) {
        const core = pickBestRoom(coverage.process, taken, processStationScore);
        if (core) return core;
    }
    const launch = pickBestRoom(coverage.launch, taken);
    if (launch) return launch;
    const process = pickBestRoom(coverage.process, taken, processStationScore);
    if (process) return process;
    if (!MY_ROOMS) return null;
    const leftover = [];
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const name = MY_ROOMS[i];
        if (taken[name] || isStationCoverageRoom(name)) continue;
        const room = Game.rooms[name];
        if (!room || !room.controller || room.level < 7) continue;
        leftover.push(name);
    }
    return pickBestRoom(leftover, taken);
}

function assignEcoRoom(powerCreep) {
    const dest = powerCreep.memory.destinationRoom;
    const taken = roomsTakenByEco(powerCreep.id);
    const destRoom = dest && Game.rooms[dest];
    const destValid = !!(destRoom && destRoom.controller && destRoom.controller.my && !taken[dest]);
    if (destValid && isProcessCandidate(destRoom)) return dest;
    if (!processStationTaken(powerCreep.id)) {
        const pick = pickEcoRoom(powerCreep.id);
        if (pick && pick !== dest) powerCreep.memory.destinationRoom = pick;
        return pick || dest;
    }
    const destCoverage = destValid && isStationCoverageRoom(dest);
    if (destCoverage) return dest;
    if (destValid && destRoom.level >= 7 && !needMoreEcoOperators()) return dest;
    const pick = pickEcoRoom(powerCreep.id);
    if (pick && pick !== dest) powerCreep.memory.destinationRoom = pick;
    return pick || dest;
}

function labNeedsOperate(room) {
    return !!pickOperateLab(room);
}

function pickLabRoom(powerCreep) {
    if (!MY_ROOMS) return null;
    const taken = roomsTakenByLab(powerCreep.id);
    const here = powerCreep.room && powerCreep.room.name;
    let best = null;
    let bestScore = Infinity;
    let fallback = null;
    let fallbackScore = Infinity;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const name = MY_ROOMS[i];
        const room = Game.rooms[name];
        if (!room || !room.memory || !room.memory.producingBoost) continue;
        if (!labNeedsOperate(room)) continue;
        const dist = here ? Game.map.getRoomLinearDistance(here, name) : 0;
        const score = dist * 10 - unboostedLabCount(room);
        if (!taken[name]) {
            if (score < bestScore || (score === bestScore && (!best || name < best))) {
                bestScore = score;
                best = name;
            }
        } else if (score < fallbackScore || (score === fallbackScore && (!fallback || name < fallback))) {
            fallbackScore = score;
            fallback = name;
        }
    }
    return best || fallback;
}

function assignLabRoom(powerCreep) {
    const room = powerCreep.room;
    if (room && room.controller && room.controller.my && labNeedsOperate(room)) {
        powerCreep.memory.destinationRoom = room.name;
        return room.name;
    }
    const pick = pickLabRoom(powerCreep);
    if (pick) powerCreep.memory.destinationRoom = pick;
    return pick || powerCreep.memory.destinationRoom;
}

function factoryPowerLevel(powerCreep) {
    const power = powerCreep.powers && powerCreep.powers[PWR_OPERATE_FACTORY];
    if (power && power.level) return power.level;
    return powerCreep.memory.factoryLevel || 0;
}

function pickMatchingFactory(powerCreep) {
    const level = factoryPowerLevel(powerCreep);
    if (!level || !MY_ROOMS) return null;
    const here = powerCreep.room && powerCreep.room.name;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const room = Game.rooms[MY_ROOMS[i]];
        const factory = room && room.factory;
        if (!factory || factory.level !== level) continue;
        if (!operateFactoryFires(factoryGateInputs(room, factory, level))) continue;
        if (powerEffectTicks(factory, PWR_OPERATE_FACTORY) >= FACTORY_REFRESH) continue;
        const dist = here ? Game.map.getRoomLinearDistance(here, room.name) : 0;
        if (dist < bestScore || (dist === bestScore && (!best || room.name < best.room.name))) {
            bestScore = dist;
            best = factory;
        }
    }
    return best;
}

function assignFactoryRoom(powerCreep) {
    const factory = pickMatchingFactory(powerCreep);
    if (factory) {
        powerCreep.memory.destinationRoom = factory.room.name;
        return factory.room.name;
    }
    return powerCreep.memory.destinationRoom;
}

function assignOperator(powerCreep) {
    const spec = powerCreep.memory.specialty;
    if (spec === SPECIALTY_LAB) return assignLabRoom(powerCreep);
    if (spec === SPECIALTY_FACTORY) return assignFactoryRoom(powerCreep);
    return assignEcoRoom(powerCreep);
}

function sourceNeedsRegen(source) {
    return source && powerEffectTicks(source, PWR_REGEN_SOURCE) < SOURCE_REFRESH;
}

function pickRoomSource(room) {
    if (!room || !room.sources) return null;
    let best = null;
    let bestTicks = Infinity;
    for (let i = 0; i < room.sources.length; i++) {
        const source = room.sources[i];
        if (!sourceNeedsRegen(source)) continue;
        const ticks = powerEffectTicks(source, PWR_REGEN_SOURCE);
        if (ticks < bestTicks) {
            bestTicks = ticks;
            best = source;
        }
    }
    return best;
}

/**
 * True when the hub pair holds the reagents for `producing`. Computed once
 * per room per tick and shared by every lab in that room.
 */
function hubReagentsReady(room, producing) {
    if (!room || !producing) return false;
    if (room._opHubTick === Game.time && room._opHubKey === producing) return room._opHub;
    const components = (typeof BOOST_COMPONENTS !== 'undefined' && BOOST_COMPONENTS[producing]) || [];
    const min = typeof LAB_REACTION_MINERAL === 'number' ? LAB_REACTION_MINERAL : 5;
    let ready = false;
    if (components.length >= 2) {
        const labs = room.labs || [];
        let haveA = false;
        let haveB = false;
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || !lab.store) continue;
            if ((lab.store[components[0]] || 0) >= min) haveA = true;
            if ((lab.store[components[1]] || 0) >= min) haveB = true;
            if (haveA && haveB) break;
        }
        ready = haveA && haveB;
    }
    room._opHubTick = Game.time;
    room._opHubKey = producing;
    room._opHub = ready;
    return ready;
}

function unboostedLabCount(room) {
    if (!room || !room.memory.producingBoost) return 0;
    const producing = room.memory.producingBoost;
    if (room._opCountTick === Game.time && room._opCountKey === producing) return room._opCount;
    const hubReady = hubReagentsReady(room, producing);
    const labs = room.labs || [];
    let n = 0;
    for (let i = 0; i < labs.length; i++) {
        if (isOperableLab(labs[i], producing, hubReady)) n++;
    }
    room._opCountTick = Game.time;
    room._opCountKey = producing;
    room._opCount = n;
    return n;
}

function isOperableLab(lab, producing, hubReady) {
    if (!lab || (lab.safeIsMy && !lab.safeIsMy())) return false;
    // Cheapest and most common reject (dry hub) goes first, before any store read.
    if (!hubReady) return false;
    const mem = lab.memory || {};
    // Cheap flag/mineral rejects before the store read. operateLabFires
    // would reject these too, but its opts object is evaluated eagerly:
    // computing getFreeCapacity() there for every hub/reagent/claimed lab
    // on every tick was the PR714 CPU spike (+8% empire CPU, bucket drop).
    if (mem.unboost || mem.itemNeeded || mem.neededBoost || mem.paused) return false;
    if (lab.mineralType && producing && lab.mineralType !== producing) return false;
    const min = typeof LAB_REACTION_MINERAL === 'number' ? LAB_REACTION_MINERAL : 5;
    const ok = operateLabFires({
        isUnboost: !!mem.unboost,
        isReagent: !!mem.itemNeeded,
        isBoostClaimed: !!mem.neededBoost,
        isPaused: !!mem.paused,
        wrongMineral: !!(lab.mineralType && producing && lab.mineralType !== producing),
        hasFreeCapacity: !!lab.store && ((lab.store.getFreeCapacity(producing) || 0) >= min),
        hubReagentsReady: !!hubReady,
    });
    if (!ok) return false;
    return powerEffectTicks(lab, PWR_OPERATE_LAB) < LAB_REFRESH;
}

function pickOperateLab(room) {
    if (!room || !room.memory.producingBoost) return null;
    if (room._opLabTick === Game.time) return room._opLab;
    const picked = pickOperateLabUncached(room);
    room._opLabTick = Game.time;
    room._opLab = picked;
    return picked;
}

function pickOperateLabUncached(room) {
    const labs = room.labs || [];
    const producing = room.memory.producingBoost;
    const hubReady = hubReagentsReady(room, producing);
    let best = null;
    let bestTicks = Infinity;
    let bestCd = -1;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!isOperableLab(lab, producing, hubReady)) continue;
        const ticks = powerEffectTicks(lab, PWR_OPERATE_LAB);
        const cd = lab.cooldown || 0;
        if (ticks < bestTicks || (ticks === bestTicks && cd > bestCd)) {
            best = lab;
            bestTicks = ticks;
            bestCd = cd;
        }
    }
    return best;
}

function canUse(powerCreep, power) {
    const info = powerCreep.powers && powerCreep.powers[power];
    if (!info || info.cooldown) return false;
    const cost = POWER_INFO[power] && POWER_INFO[power].ops;
    if (cost && powerCreep.ops < cost) return false;
    return true;
}

function threatLevelOf(room) {
    try {
        if (!room || typeof INTEL === 'undefined' || !INTEL) return 0;
        const intel = INTEL[room.name];
        return (intel && intel.threatLevel) || 0;
    } catch (e) {
        return 0;
    }
}

function armedHostileHere(room) {
    const list = room && room.hostileCreeps;
    if (!list || !list.length) return false;
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || !hostile.hasActiveBodyparts) continue;
        try {
            if (hostile.hasActiveBodyparts(ATTACK) || hostile.hasActiveBodyparts(RANGED_ATTACK)) return true;
        } catch (e) {
            return true;
        }
    }
    return false;
}

function liveThreat(room) {
    if (!room) return 0;
    if (room._opLevelTick === Game.time) return room._opLevel || 0;
    let level = threatLevelOf(room);
    try {
        if (level < 2 && armedHostileHere(room)) level = 2;
    } catch (e) { /* intel level stands */ }
    room._opLevelTick = Game.time;
    room._opLevel = level;
    return level;
}

function roomThreatened(room) {
    return liveThreat(room) >= 2;
}

function safeMove(powerCreep, target, range) {
    const opts = {range: range == null ? 1 : range};
    try {
        if (roomThreatened(powerCreep.room)) opts.avoidHostiles = true;
    } catch (e) { /* plain move */ }
    powerCreep.shibMove(target, opts);
}

function abilitySwitch(powerCreep, power, target) {
    switch (powerCreep.usePower(power, target)) {
        case OK:
            return true;
        case ERR_NOT_IN_RANGE:
            if (target) safeMove(powerCreep, target, POWER_INFO[power].range);
            return true;
        case ERR_NOT_ENOUGH_RESOURCES:
            return false;
        default:
            return false;
    }
}

function tryEnableRoom(powerCreep) {
    const controller = powerCreep.room.controller;
    if (!controller || !controller.my || controller.isPowerEnabled) return false;
    switch (powerCreep.enableRoom(controller)) {
        case OK:
            return true;
        case ERR_NOT_IN_RANGE:
            powerCreep.shibMove(controller, {range: 1});
            return true;
        default:
            return false;
    }
}

function pushCore(out, obj) {
    if (obj && obj.pos) out.push({x: obj.pos.x, y: obj.pos.y});
}

function invadersAreLowRisk(room) {
    if (room._opLowRiskTick === Game.time) return !!room._opLowRisk;
    let low = true;
    try {
        const list = room.hostileCreeps || [];
        const raw = [];
        for (let i = 0; i < list.length; i++) {
            const hostile = list[i];
            if (!hostile || !hostile.pos) continue;
            raw.push({id: hostile.id, x: hostile.pos.x, y: hostile.pos.y, parts: hostile.body});
        }
        if (raw.length) {
            const hd = require('module.homeDefense');
            const ramparts = [];
            const walls = room.ramparts || [];
            for (let i = 0; i < walls.length; i++) {
                const rampart = walls[i];
                if (rampart && rampart.pos) ramparts.push({x: rampart.pos.x, y: rampart.pos.y});
            }
            const cores = [];
            pushCore(cores, room.controller);
            pushCore(cores, room.storage);
            pushCore(cores, room.terminal);
            const spawns = room.spawns || [];
            for (let i = 0; i < spawns.length; i++) pushCore(cores, spawns[i]);
            const towers = room.towers || [];
            for (let i = 0; i < towers.length; i++) pushCore(cores, towers[i]);
            low = typeof hd.waveIsLowRisk === 'function' ? !!hd.waveIsLowRisk(raw, ramparts, cores) : false;
        }
    } catch (e) {
        low = false;
    }
    room._opLowRiskTick = Game.time;
    room._opLowRisk = low;
    return low;
}

function tryTower(powerCreep) {
    try {
        if (!canUse(powerCreep, PWR_OPERATE_TOWER)) return false;
        const room = powerCreep.room;
        if (!room) return false;
        const level = liveThreat(room);
        const lowRisk = level === 2 ? invadersAreLowRisk(room) : true;
        if (!operateTowerFires(level, lowRisk)) return false;
        const tower = _.find(room.impassibleStructures, s => isMine(s) && s.structureType === STRUCTURE_TOWER && powerEffectTicks(s, PWR_OPERATE_TOWER) < 20);
        if (!tower) return false;
        powerCreep.say('TOWER', true);
        return abilitySwitch(powerCreep, PWR_OPERATE_TOWER, tower);
    } catch (e) {
        return false;
    }
}

// A hostile can damage a rampart now only with ATTACK or WORK within range 1,
// or RANGED_ATTACK within range 3. Anything else (healers, distant invaders,
// scouts) is not a reason to spend FORTIFY.
function hostileCanDamageRampart(hostile, range) {
    if (range > 3) return false;
    try {
        if (range <= 1 && (hostile.hasActiveBodyparts(ATTACK) || hostile.hasActiveBodyparts(WORK))) return true;
        return hostile.hasActiveBodyparts(RANGED_ATTACK);
    } catch (e) {
        return range <= 1;
    }
}

function pickThreatenedRampart(room) {
    const ramparts = room.ramparts || [];
    const hostiles = room.hostileCreeps || [];
    if (!ramparts.length || !hostiles.length) return null;
    let best = null;
    let bestRange = Infinity;
    let bestHits = Infinity;
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        if (!rampart || !rampart.pos || !isMine(rampart)) continue;
        if (powerEffectTicks(rampart, PWR_FORTIFY) > 0) continue;
        let range = Infinity;
        for (let j = 0; j < hostiles.length; j++) {
            const hostile = hostiles[j];
            if (!hostile || !hostile.pos) continue;
            const r = rampart.pos.getRangeTo(hostile.pos);
            if (r >= range || r > 3) continue;
            if (hostileCanDamageRampart(hostile, r)) range = r;
        }
        if (range === Infinity) continue;
        const hits = rampart.hits || 0;
        if (range < bestRange || (range === bestRange && hits < bestHits)) {
            best = rampart;
            bestRange = range;
            bestHits = hits;
        }
    }
    return best;
}

/**
 * Fortify the owned rampart nearest to siege hostiles. Gated on power
 * ownership, cooldown, and ops via canUse; movement to range is handled
 * by abilitySwitch.
 */
function fortifyThreatenedRampart(powerCreep) {
    try {
        if (!canUse(powerCreep, PWR_FORTIFY)) return false;
        const room = powerCreep.room;
        if (!room || !room.ramparts || !room.ramparts.length) return false;
        const target = pickThreatenedRampart(room);
        if (!target) return false;
        powerCreep.say('FORTIFY', true);
        return abilitySwitch(powerCreep, PWR_FORTIFY, target);
    } catch (e) {
        return false;
    }
}

function tryExtensions(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_EXTENSION)) return false;
    const room = powerCreep.room;
    if (!room.energyCapacityAvailable) return false;
    if (1 - (room.energyAvailable / room.energyCapacityAvailable) <= 0.2) return false;
    const store = (room.storage && room.storage.store[RESOURCE_ENERGY] >= 5000) ? room.storage
        : (room.terminal && room.terminal.store[RESOURCE_ENERGY] >= 5000) ? room.terminal : null;
    if (!store) return false;
    powerCreep.say('FILL', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_EXTENSION, store);
}

function spawnQueueDepth(room) {
    try {
        if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES || !room) return 0;
        const queue = CREEP_QUEUES[room.name];
        return queue ? _.size(queue) : 0;
    } catch (e) {
        return 0;
    }
}

function spawnGateOpen(room, spawns) {
    try {
        let busy = 0;
        for (let i = 0; i < spawns.length; i++) {
            if (spawns[i] && spawns[i].spawning) busy++;
        }
        return operateSpawnFires({
            threatLevel: liveThreat(room),
            busySpawns: busy,
            queueDepth: spawnQueueDepth(room),
        });
    } catch (e) {
        return true;
    }
}

function trySpawn(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_SPAWN)) return false;
    const spawns = powerCreep.room.spawns && powerCreep.room.spawns.length
        ? powerCreep.room.spawns
        : _.filter(powerCreep.room.impassibleStructures, s => isMine(s) && s.structureType === STRUCTURE_SPAWN);
    let best = null;
    let bestTicks = Infinity;
    let bestBusy = false;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!isMine(s)) continue;
        const ticks = powerEffectTicks(s, PWR_OPERATE_SPAWN);
        if (ticks >= SPAWN_REFRESH) continue;
        const busy = !!s.spawning;
        if (busy !== bestBusy ? busy : ticks < bestTicks) {
            best = s;
            bestTicks = ticks;
            bestBusy = busy;
        }
    }
    if (!best) return false;
    if (!spawnGateOpen(powerCreep.room, spawns)) return false;
    powerCreep.say('SPAWN', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_SPAWN, best);
}

function tryMineral(powerCreep) {
    if (!canUse(powerCreep, PWR_REGEN_MINERAL)) return false;
    const mineral = powerCreep.room.mineral;
    if (!mineral || mineral.ticksToRegeneration) return false;
    if (powerEffectTicks(mineral, PWR_REGEN_MINERAL)) return false;
    powerCreep.say('MINERAL', true);
    return abilitySwitch(powerCreep, PWR_REGEN_MINERAL, mineral);
}

/**
 * Upgrader capacity that can consume an OPERATE_CONTROLLER boost: live
 * upgrader WORK, or a spawn that the RCL8 planner will fill with one.
 */
function upgradeConsumerCapacity(room) {
    const creeps = room.myCreeps || [];
    let work = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && !c.spawning && c.memory && c.memory.role === 'upgrader') {
            work += c.getActiveBodyparts ? c.getActiveBodyparts(WORK) : 1;
        }
    }
    if (work > 0) return work;
    return room.spawns && room.spawns.length ? 1 : 0;
}

function tryOperateController(powerCreep) {
    try {
        if (!canUse(powerCreep, PWR_OPERATE_CONTROLLER)) return false;
        const room = powerCreep.room;
        const controller = room && room.controller;
        if (!controller || !controller.my) return false;
        const storageEnergy = (room.storage && room.storage.store[RESOURCE_ENERGY]) || 0;
        // Loaded here so the role does not need the governor until a cast
        // is actually evaluated.
        const energyGov = require('module.energyGovernor');
        const opsCost = (POWER_INFO[PWR_OPERATE_CONTROLLER] && POWER_INFO[PWR_OPERATE_CONTROLLER].ops) || 0;
        const carried = powerCreep.store[RESOURCE_OPS] || 0;
        const opts = {
            controllerLevel: controller.level,
            // upgradeBlocked is ticks remaining, not an absolute game tick.
            upgradeBlocked: controllerUpgradeBlocked(controller.upgradeBlocked),
            threatLevel: liveThreat(room),
            effectTicks: powerEffectTicks(controller, PWR_OPERATE_CONTROLLER),
            carriedOps: carried,
            opsCost: opsCost,
            consumerCapacity: upgradeConsumerCapacity(room),
            storageEnergy: storageEnergy,
            surplusFloor: energyGov.controllerSurplusFloor(room),
            governorSurplus: energyGov.controllerSurplusAllowed(room, storageEnergy),
        };
        if (!operateControllerFires(opts)) {
            // Only ops are missing: top up from the room stock, then cast.
            if (!(opsCost > 0) || carried >= opsCost) return false;
            if (!operateControllerFires(Object.assign({}, opts, {carriedOps: opsCost}))) return false;
            const capacity = (powerCreep.store.getCapacity(RESOURCE_OPS) || powerCreep.store.getCapacity()) || 0;
            const need = opsWithdrawAmount(carried, capacity, opsCost);
            return need > 0 ? withdrawDefenseOps(powerCreep, need) : false;
        }
        powerCreep.say('CTRL', true);
        return abilitySwitch(powerCreep, PWR_OPERATE_CONTROLLER, controller);
    } catch (e) {
        return false;
    }
}

function tryFactory(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_FACTORY)) return false;
    const level = powerCreep.powers[PWR_OPERATE_FACTORY].level;
    const factory = powerCreep.room.factory;
    if (!factory || factory.level !== level) return false;
    if (!operateFactoryFires(factoryGateInputs(powerCreep.room, factory, level))) return false;
    if (powerEffectTicks(factory, PWR_OPERATE_FACTORY) >= FACTORY_REFRESH) return false;
    powerCreep.say('FACTORY', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_FACTORY, factory);
}

function tryLab(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_LAB)) return false;
    const lab = pickOperateLab(powerCreep.room);
    if (!lab) return false;
    powerCreep.say('LAB', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_LAB, lab);
}

function storeFillInputs(structure) {
    const store = structure && structure.store;
    const used = store && store.getUsedCapacity ? store.getUsedCapacity() : 0;
    const base = store && store.getCapacity ? store.getCapacity() : 0;
    return {usedCapacity: used || 0, baseCapacity: base || 0};
}

function terminalGateInputs(room, terminal) {
    return Object.assign({
        isMarketHub: !!(room.memory && room.memory.marketHub),
        hasPendingTransfer: !!(room.memory && room.memory.pendingTransfer),
        onCooldown: !!terminal.cooldown,
    }, storeFillInputs(terminal));
}

function factoryGateInputs(room, factory, level) {
    const needed = room.memory && room.memory.neededCommodity;
    const info = needed && typeof COMMODITIES !== 'undefined' ? COMMODITIES[needed] : null;
    return {
        producing: !!factory.cooldown,
        neededCommodity: (info && info.level) || 0,
        factoryLevel: level,
    };
}

function tryTerminal(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_TERMINAL)) return false;
    const terminal = powerCreep.room.terminal;
    if (!terminal || (terminal.safeIsMy && !terminal.safeIsMy())) return false;
    if (!operateTerminalFires(terminalGateInputs(powerCreep.room, terminal))) return false;
    if (powerEffectTicks(terminal, PWR_OPERATE_TERMINAL) >= 50) return false;
    powerCreep.say('TERM', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_TERMINAL, terminal);
}

function tryStorage(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_STORAGE)) return false;
    const storage = powerCreep.room.storage;
    if (!storage || (storage.safeIsMy && !storage.safeIsMy())) return false;
    if (!operateStorageFires(storeFillInputs(storage))) return false;
    if (powerEffectTicks(storage, PWR_OPERATE_STORAGE) >= 50) return false;
    powerCreep.say('STORE', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_STORAGE, storage);
}

function powerStockAvailable(room) {
    const sources = [room.powerSpawn, room.storage, room.terminal];
    let total = 0;
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (src && src.store) total += src.store[RESOURCE_POWER] || 0;
    }
    return total;
}

function tryOperatePower(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_POWER)) return false;
    try {
        if (threatDefense(liveThreat(powerCreep.room))) return false;
    } catch (e) {
        return false;
    }
    if (!isProcessCandidate(powerCreep.room)) return false;
    try {
        const stock = powerStockAvailable(powerCreep.room);
        if (!operatePowerFires({canProcessPower: true, powerAvailable: stock})) return false;
    } catch (e) { /* keep the old gating when the stock read fails */ }
    const processRooms = getPowerProcessRoomNames();
    if (!processRooms.length || processRooms.indexOf(powerCreep.room.name) === -1) return false;
    const spawn = _.find(powerCreep.room.impassibleStructures, s => isMine(s) && s.structureType === STRUCTURE_POWER_SPAWN
        && powerEffectTicks(s, PWR_OPERATE_POWER) < POWER_REFRESH);
    if (!spawn) return false;
    powerCreep.say('POWER', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_POWER, spawn);
}

function trySource(powerCreep, source) {
    if (!source || !canUse(powerCreep, PWR_REGEN_SOURCE)) return false;
    powerCreep.say('SOURCE', true);
    return abilitySwitch(powerCreep, PWR_REGEN_SOURCE, source);
}

function tryDepositOps(powerCreep) {
    try {
        const level = liveThreat(powerCreep.room);
        if (threatDefense(level) || operatorHoldsRampart(level, powerCreep.hits, powerCreep.hitsMax)) return false;
    } catch (e) { /* deposit stays available if the read failed */ }
    if (!powerCreep.store[RESOURCE_OPS] || powerCreep.store[RESOURCE_OPS] < powerCreep.store.getCapacity()) return false;
    const terminal = powerCreep.room.terminal;
    if (!terminal || !terminal.store.getFreeCapacity()) return false;
    switch (powerCreep.transfer(terminal, RESOURCE_OPS, Math.floor(powerCreep.store[RESOURCE_OPS] * 0.5))) {
        case OK:
            return true;
        case ERR_NOT_IN_RANGE:
            powerCreep.shibMove(terminal);
            return true;
        default:
            return false;
    }
}

function shouldShelter(powerCreep) {
    try {
        return operatorHoldsRampart(liveThreat(powerCreep.room), powerCreep.hits, powerCreep.hitsMax);
    } catch (e) {
        return false;
    }
}

function shelterNow(powerCreep) {
    try {
        const parked = powerCreep.parkOnOwnedRampart && powerCreep.parkOnOwnedRampart();
        return parked === 'move' || parked === 'stay';
    } catch (e) {
        return false;
    }
}

function topUpDefenseOps(powerCreep) {
    try {
        if (!threatDefense(liveThreat(powerCreep.room))) return false;
        const carried = powerCreep.store[RESOURCE_OPS] || 0;
        const capacity = (powerCreep.store.getCapacity(RESOURCE_OPS) || powerCreep.store.getCapacity()) || 0;
        const need = opsWithdrawAmount(carried, capacity);
        if (!(need > 0)) return false;
        return withdrawDefenseOps(powerCreep, need);
    } catch (e) {
        return false;
    }
}

function doEcoWork(powerCreep, generalist) {
    if (tryTower(powerCreep)) return true;
    if (trySpawn(powerCreep)) return true;
    if (topUpDefenseOps(powerCreep)) return true;
    // Sheltering wins over the walk to a rampart. Fortify only when not sheltering.
    const sheltering = shouldShelter(powerCreep);
    if (sheltering && shelterNow(powerCreep)) return true;
    if (!sheltering && fortifyThreatenedRampart(powerCreep)) return true;
    if (tryOperatePower(powerCreep)) return true;
    if (trySource(powerCreep, pickRoomSource(powerCreep.room))) return true;
    if (tryExtensions(powerCreep)) return true;
    if (tryOperateController(powerCreep)) return true;
    if (generalist && tryMineral(powerCreep)) return true;
    if (generalist && tryFactory(powerCreep)) return true;
    if (generalist && tryLab(powerCreep)) return true;
    return tryDepositOps(powerCreep);
}

function doLabWork(powerCreep, assigned) {
    if (tryTower(powerCreep)) return true;
    if (shouldShelter(powerCreep)) {
        if (trySpawn(powerCreep)) return true;
        if (topUpDefenseOps(powerCreep)) return true;
        if (shelterNow(powerCreep)) return true;
    }
    if (tryLab(powerCreep)) return true;
    if (assigned && assigned !== powerCreep.room.name) {
        powerCreep.shibMove(new RoomPosition(25, 25, assigned), {range: 24});
        return true;
    }
    if (tryTerminal(powerCreep)) return true;
    if (trySpawn(powerCreep)) return true;
    if (tryExtensions(powerCreep)) return true;
    return tryDepositOps(powerCreep);
}

function doFactoryWork(powerCreep, assigned) {
    if (tryTower(powerCreep)) return true;
    if (shouldShelter(powerCreep)) {
        if (trySpawn(powerCreep)) return true;
        if (topUpDefenseOps(powerCreep)) return true;
        if (shelterNow(powerCreep)) return true;
    }
    const factory = pickMatchingFactory(powerCreep);
    if (factory) {
        if (factory.room.name !== powerCreep.room.name) {
            powerCreep.shibMove(new RoomPosition(25, 25, factory.room.name), {range: 24});
            return true;
        }
        if (tryFactory(powerCreep)) return true;
    }
    if (assigned && assigned !== powerCreep.room.name) {
        powerCreep.shibMove(new RoomPosition(25, 25, assigned), {range: 24});
        return true;
    }
    if (tryTerminal(powerCreep)) return true;
    if (tryStorage(powerCreep)) return true;
    if (tryExtensions(powerCreep)) return true;
    return tryDepositOps(powerCreep);
}

function needsPowerLevel(powerCreep, power, maxLevel) {
    const info = POWER_INFO[power];
    if (!info) return false;
    const current = (powerCreep.powers[power] && powerCreep.powers[power].level) || 0;
    if (current >= maxLevel) return false;
    const required = info.level[current];
    return powerCreep.level >= required;
}

function upgradePlan(powerCreep) {
    const spec = powerCreep.memory.specialty;
    if (spec === SPECIALTY_LAB) return LAB_PLAN;
    if (spec === SPECIALTY_FACTORY) {
        const target = powerCreep.memory.factoryLevel || 1;
        return FACTORY_PLAN.map(step => step.power === PWR_OPERATE_FACTORY ? {power: step.power, max: target} : step);
    }
    if (spec === SPECIALTY_GENERALIST) return GENERALIST_PLAN;
    return ECO_PLAN;
}

function canUpgrade(powerCreep) {
    if (getSparePowerLevels() === 0 || powerCreep.level >= 25) return false;
    const lowest = getLowestMyOperator();
    if (lowest.id && lowest.id !== powerCreep.id) return false;
    const spec = powerCreep.memory.specialty;
    if ((spec === SPECIALTY_ECO || spec === SPECIALTY_GENERALIST) && needMoreEcoOperators() && hasPowerOperator()) {
        const spawn = powerCreep.powers && powerCreep.powers[PWR_OPERATE_SPAWN];
        if (spawn && spawn.level >= SPAWN_READY_LEVEL) return false;
    }
    if (spec === SPECIALTY_LAB && powerCreep.level >= 11 && needMoreLabOperators()) return false;
    return true;
}

function upgradePowers(powerCreep) {
    if (!canUpgrade(powerCreep)) return;
    const plan = upgradePlan(powerCreep);
    for (let i = 0; i < plan.length; i++) {
        if (needsPowerLevel(powerCreep, plan[i].power, plan[i].max)) {
            return upgradeSwitch(powerCreep, plan[i].power);
        }
    }
}

function upgradeSwitch(powerCreep, power) {
    switch (powerCreep.upgrade(power)) {
        case OK:
            log.a(powerCreep.name + ' just upgraded the ' + power + ' ability.');
            break;
        case ERR_NOT_ENOUGH_RESOURCES:
            return;
        case ERR_FULL:
            break;
    }
}

function withdrawDefenseOps(powerCreep, amount) {
    const room = powerCreep.room;
    if (!room || !(amount > 0)) return false;
    let store = null;
    if (room.storage && room.storage.store && room.storage.store[RESOURCE_OPS] > 0) store = room.storage;
    else if (room.terminal && room.terminal.store && room.terminal.store[RESOURCE_OPS] > 0) store = room.terminal;
    if (!store) return false;
    let take = amount;
    try {
        const free = powerCreep.store.getFreeCapacity(RESOURCE_OPS);
        if (free != null && free >= 0) take = Math.min(take, free);
    } catch (e) { /* capacity read failed; withdraw still asks for amount */ }
    take = Math.min(take, store.store[RESOURCE_OPS] || 0);
    if (!(take > 0)) return false;
    switch (powerCreep.withdraw(store, RESOURCE_OPS, take)) {
        case OK:
            return true;
        case ERR_NOT_IN_RANGE:
            safeMove(powerCreep, store, 1);
            return true;
        default:
            return false;
    }
}

function handleOpsInventory(powerCreep) {
    let holding = false;
    try {
        const level = liveThreat(powerCreep.room);
        holding = operatorHoldsRampart(level, powerCreep.hits, powerCreep.hitsMax);
        if (threatDefense(level)) return false;
    } catch (e) { /* fall through to the normal deposit */ }
    if (holding) return false;
    let opsStock = 0;
    try {
        opsStock = require('termKeep').warehouseAmount(powerCreep.room, RESOURCE_OPS) || 0;
    } catch (e) {
        opsStock = ((powerCreep.room.storage && powerCreep.room.storage.store[RESOURCE_OPS]) || 0)
            + ((powerCreep.room.terminal && powerCreep.room.terminal.store[RESOURCE_OPS]) || 0);
    }
    if (opsStock && _.size(powerCreep.powers) > 1 && powerCreep.store[RESOURCE_OPS] < powerCreep.store.getCapacity(RESOURCE_OPS) * 0.5) {
        let store;
        if (powerCreep.room.storage && powerCreep.room.storage.store[RESOURCE_OPS]) store = powerCreep.room.storage;
        else if (powerCreep.room.terminal && powerCreep.room.terminal.store[RESOURCE_OPS]) store = powerCreep.room.terminal;
        if (store) {
            switch (powerCreep.withdraw(store, RESOURCE_OPS)) {
                case OK:
                    return true;
                case ERR_NOT_IN_RANGE:
                    powerCreep.shibMove(store);
                    return true;
            }
        }
    }
    const carriedOps = powerCreep.store[RESOURCE_OPS] || 0;
    const opsCapacity = powerCreep.store.getCapacity() || 0;
    const powerCount = _.size(powerCreep.powers);
    if (carriedOps && powerCreep.room.terminal && powerCreep.room.terminal.store.getFreeCapacity()
        && shouldDepositOps(carriedOps, opsCapacity, powerCount)) {
        const amount = opsDepositAmount(carriedOps, opsCapacity, powerCount);
        if (!(amount > 0)) return false;
        switch (powerCreep.transfer(powerCreep.room.terminal, RESOURCE_OPS, amount)) {
            case OK:
                return true;
            case ERR_NOT_IN_RANGE:
                powerCreep.shibMove(powerCreep.room.terminal);
                return true;
        }
    }
    return false;
}

function ownedPowerSpawn(room) {
    if (!room) return null;
    const spawn = room.powerSpawn;
    if (!spawn || !isMine(spawn)) return null;
    try {
        if (spawn.isActive && !spawn.isActive()) return null;
    } catch (e) { /* missing isActive */
    }
    return spawn;
}

function renewLeadTicks(fromRoom, spawnRoom) {
    if (!fromRoom || !spawnRoom || fromRoom === spawnRoom) return 400;
    const linear = Game.map.getRoomLinearDistance(fromRoom, spawnRoom) || 1;
    return Math.min(2000, linear * 80 + 400);
}

function findNearestPowerSpawn(powerCreep) {
    const here = ownedPowerSpawn(powerCreep.room);
    if (here) return here;
    const from = powerCreep.room && powerCreep.room.name;
    let best = null;
    let bestDist = Infinity;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        const spawn = ownedPowerSpawn(room);
        if (!spawn) continue;
        const dist = from ? (Game.map.getRoomLinearDistance(from, names[i]) || 0) : 0;
        if (dist < bestDist || (dist === bestDist && names[i] < (best.room && best.room.name))) {
            bestDist = dist;
            best = spawn;
        }
    }
    return best;
}

function handleRenew(powerCreep) {
    if (!powerCreep.ticksToLive || powerCreep.ticksToLive > 2000) return false;
    const spawn = findNearestPowerSpawn(powerCreep);
    if (!spawn) return false;
    const from = powerCreep.room && powerCreep.room.name;
    if (powerCreep.ticksToLive > renewLeadTicks(from, spawn.room.name)) return false;
    powerCreep.idle = 0;
    const result = powerCreep.renew(spawn);
    if (result === OK) return false;
    if (powerCreep.room && powerCreep.room.powerSpawn
        && powerCreep.pos.isEqualTo(powerCreep.room.powerSpawn.pos)) {
        powerCreep.stepOffPowerSpawn();
        return true;
    }
    const opts = {range: 1};
    try {
        if (roomThreatened(powerCreep.room) || roomThreatened(spawn.room)) opts.avoidHostiles = true;
    } catch (e) { /* renew still walks */ }
    powerCreep.shibMove(spawn, opts);
    return true;
}

module.exports.handleRenew = handleRenew;
module.exports.upgradePowers = upgradePowers;
module.exports.tryOperateController = tryOperateController;

module.exports.role = function (powerCreep) {
    if (!powerCreep.ticksToLive) return;
    if (handleRenew(powerCreep)) return;
    if (powerCreep.stepOffPowerSpawn()) return;
    if (powerCreep.borderCheck()) return;
    ensureSpecialty(powerCreep);
    upgradePowers(powerCreep);
    const opsPower = powerCreep.powers[PWR_GENERATE_OPS];
    if (opsPower && !opsPower.cooldown && powerCreep.room) {
        const room = powerCreep.room;
        const carried = powerCreep.store[RESOURCE_OPS] || 0;
        const capacity = powerCreep.store.getCapacity() || 0;
        const roomOps = ((room.storage && room.storage.store[RESOURCE_OPS]) || 0)
            + ((room.terminal && room.terminal.store[RESOURCE_OPS]) || 0);
        if (shouldGenerateOps(carried, capacity, roomOps, _.size(powerCreep.powers))) {
            powerCreep.usePower(PWR_GENERATE_OPS);
        }
    }
    if (handleOpsInventory(powerCreep)) return;
    if (!powerCreep.level) return powerCreep.idleFor(10);

    const assigned = assignOperator(powerCreep);
    if (tryEnableRoom(powerCreep)) return;

    const spec = powerCreep.memory.specialty;
    const stayForWork = spec === SPECIALTY_LAB || spec === SPECIALTY_FACTORY;
    let holdRoom = false;
    try {
        const here = powerCreep.room;
        holdRoom = !!(here && here.controller && here.controller.my && shouldShelter(powerCreep));
    } catch (e) { holdRoom = false; }
    if (!stayForWork && !holdRoom && assigned && assigned !== powerCreep.room.name) {
        return powerCreep.shibMove(new RoomPosition(25, 25, assigned), {range: 24});
    }

    const controller = powerCreep.room.controller;
    if (!controller || !controller.my) {
        if (assigned && assigned !== powerCreep.room.name) {
            return powerCreep.shibMove(new RoomPosition(25, 25, assigned), {range: 24});
        }
        return powerCreep.idleFor(5);
    }

    let acted = false;
    if (spec === SPECIALTY_LAB) acted = doLabWork(powerCreep, assigned);
    else if (spec === SPECIALTY_FACTORY) acted = doFactoryWork(powerCreep, assigned);
    else acted = doEcoWork(powerCreep, spec === SPECIALTY_GENERALIST);

    if (!acted) powerCreep.idleFor(5);
};
