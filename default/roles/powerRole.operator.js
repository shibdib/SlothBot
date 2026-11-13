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
 * Rank-1 operate-tower, shield, and fortify are on that same plan, ahead of
 * the later eco ranks. The spawn-3 gate does not freeze those three.
 */

const {
    SPECIALTY_ECO,
    SPECIALTY_LAB,
    SPECIALTY_FACTORY,
    SPECIALTY_GENERALIST,
    isEcoCover,
    needMoreEcoOperators,
    planFor,
    selectUpgradeStep,
    upgradeFrozen,
    canUpgrade,
    liveThreatLevel,
    getStationCoverage,
    isStationCoverageRoom,
    isProcessCandidate,
    getPowerProcessRoomNames,
} = require('powerSpec');
const {shouldDepositOps, opsDepositAmount, shouldGenerateOps} = require('powerPlan');
const homeDefense = require('module.homeDefense');

const SOURCE_REFRESH = 40;
const LAB_REFRESH = 80;
const FACTORY_REFRESH = 80;
const SPAWN_REFRESH = 200;
const POWER_REFRESH = 200;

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

function unboostedLabCount(room) {
    if (!room || !room.memory.producingBoost) return 0;
    const labs = room.labs || [];
    let n = 0;
    for (let i = 0; i < labs.length; i++) {
        if (isOperableLab(labs[i], room.memory.producingBoost)) n++;
    }
    return n;
}

function isOperableLab(lab, producing) {
    if (!lab || (lab.safeIsMy && !lab.safeIsMy())) return false;
    const mem = lab.memory;
    if (mem && (mem.itemNeeded || mem.neededBoost || mem.paused)) return false;
    if (lab.mineralType && producing && lab.mineralType !== producing) return false;
    return powerEffectTicks(lab, PWR_OPERATE_LAB) < LAB_REFRESH;
}

function pickOperateLab(room) {
    if (!room || !room.memory.producingBoost) return null;
    const labs = room.labs || [];
    const producing = room.memory.producingBoost;
    let best = null;
    let bestTicks = Infinity;
    let bestCd = -1;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!isOperableLab(lab, producing)) continue;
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

function abilitySwitch(powerCreep, power, target) {
    switch (powerCreep.usePower(power, target)) {
        case OK:
            return true;
        case ERR_NOT_IN_RANGE:
            if (target) powerCreep.shibMove(target, {range: POWER_INFO[power].range});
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

function roomThreat(powerCreep) {
    if (!powerCreep || !powerCreep.room || typeof INTEL === 'undefined' || !INTEL) return 0;
    return liveThreatLevel(INTEL[powerCreep.room.name]);
}

function tryTower(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_TOWER)) return false;
    // Same live threatLevel a tower-trigger fix reads. responseNeeded is never written.
    if (!(roomThreat(powerCreep) > 0)) return false;
    const tower = _.find(powerCreep.room.impassibleStructures, s => isMine(s) && s.structureType === STRUCTURE_TOWER && powerEffectTicks(s, PWR_OPERATE_TOWER) < 20);
    if (!tower) return false;
    powerCreep.say('TOWER', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_TOWER, tower);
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

function trySpawn(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_SPAWN)) return false;
    const spawns = powerCreep.room.spawns && powerCreep.room.spawns.length
        ? powerCreep.room.spawns
        : _.filter(powerCreep.room.impassibleStructures, s => isMine(s) && s.structureType === STRUCTURE_SPAWN);
    let best = null;
    let bestTicks = Infinity;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!isMine(s)) continue;
        const ticks = powerEffectTicks(s, PWR_OPERATE_SPAWN);
        if (ticks >= SPAWN_REFRESH) continue;
        if (ticks < bestTicks) {
            bestTicks = ticks;
            best = s;
        }
    }
    if (!best) return false;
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

function tryFactory(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_FACTORY)) return false;
    const level = powerCreep.powers[PWR_OPERATE_FACTORY].level;
    const factory = powerCreep.room.factory;
    if (!factory || factory.level !== level) return false;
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

function tryTerminal(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_TERMINAL)) return false;
    const terminal = powerCreep.room.terminal;
    if (!terminal || (terminal.safeIsMy && !terminal.safeIsMy())) return false;
    if (powerEffectTicks(terminal, PWR_OPERATE_TERMINAL) >= 50) return false;
    powerCreep.say('TERM', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_TERMINAL, terminal);
}

function tryStorage(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_STORAGE)) return false;
    const storage = powerCreep.room.storage;
    if (!storage || (storage.safeIsMy && !storage.safeIsMy())) return false;
    if (powerEffectTicks(storage, PWR_OPERATE_STORAGE) >= 50) return false;
    powerCreep.say('STORE', true);
    return abilitySwitch(powerCreep, PWR_OPERATE_STORAGE, storage);
}

function tryOperatePower(powerCreep) {
    if (!canUse(powerCreep, PWR_OPERATE_POWER)) return false;
    if (!isProcessCandidate(powerCreep.room)) return false;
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

function shieldCost() {
    const info = typeof POWER_INFO !== 'undefined' && POWER_INFO[PWR_SHIELD];
    const cost = info && info.energy;
    return cost > 0 ? cost : 100;
}

function energyBank(room, cost) {
    if (!room) return null;
    const storage = room.storage;
    const terminal = room.terminal;
    if (storage && (storage.store[RESOURCE_ENERGY] || 0) >= cost) return storage;
    if (terminal && (terminal.store[RESOURCE_ENERGY] || 0) >= cost) return terminal;
    return null;
}

function opsDump(room) {
    if (!room) return null;
    const terminal = room.terminal;
    const storage = room.storage;
    const free = (store) => store && store.store && store.store.getFreeCapacity && store.store.getFreeCapacity(RESOURCE_OPS);
    if (free(terminal) > 0) return terminal;
    if (free(storage) > 0) return storage;
    return null;
}

function clearShieldPrep(powerCreep) {
    if (powerCreep.memory && powerCreep.memory._sh) delete powerCreep.memory._sh;
}

function onRampart(powerCreep) {
    const pos = powerCreep.pos;
    if (!pos || !pos.checkForRampart) return false;
    return !!pos.checkForRampart();
}

// Shield spends 100 energy and cannot be cast on a rampart tile. The store
// is 100, so ops have to leave first. memory._sh holds that window so the
// ops withdraw does not refill the store before the cast.
function tryShield(powerCreep, threat) {
    try {
        const power = powerCreep.powers && powerCreep.powers[PWR_SHIELD];
        if (!power || power.cooldown) {
            clearShieldPrep(powerCreep);
            return false;
        }
        const hurt = powerCreep.hitsMax > 0 && powerCreep.hits < powerCreep.hitsMax;
        if (onRampart(powerCreep) || !(threat > 0 || hurt)) {
            clearShieldPrep(powerCreep);
            return false;
        }
        const cost = shieldCost();
        const energy = (powerCreep.store && powerCreep.store[RESOURCE_ENERGY]) || 0;
        if (energy >= cost) {
            clearShieldPrep(powerCreep);
            if (powerCreep.usePower(PWR_SHIELD) === OK) {
                powerCreep.say('SHIELD', true);
                return true;
            }
            return false;
        }
        const bank = energyBank(powerCreep.room, cost);
        if (!bank) {
            clearShieldPrep(powerCreep);
            return false;
        }
        const ops = (powerCreep.store && powerCreep.store[RESOURCE_OPS]) || 0;
        if (ops > 0) {
            const dump = opsDump(powerCreep.room);
            if (!dump) {
                clearShieldPrep(powerCreep);
                return false;
            }
            const moved = powerCreep.transfer(dump, RESOURCE_OPS, ops);
            if (moved !== OK && moved !== ERR_NOT_IN_RANGE) {
                clearShieldPrep(powerCreep);
                return false;
            }
            if (powerCreep.memory) powerCreep.memory._sh = Game.time + 6;
            if (moved === ERR_NOT_IN_RANGE) powerCreep.shibMove(dump);
            return true;
        }
        const pulled = powerCreep.withdraw(bank, RESOURCE_ENERGY, cost - energy);
        if (pulled !== OK && pulled !== ERR_NOT_IN_RANGE) {
            clearShieldPrep(powerCreep);
            return false;
        }
        if (powerCreep.memory) powerCreep.memory._sh = Game.time + 6;
        if (pulled === ERR_NOT_IN_RANGE) powerCreep.shibMove(bank);
        return true;
    } catch (e) {
        return false;
    }
}

function barrierRows(room) {
    const out = [];
    let list = room.barriers;
    if (!list || !list.length) {
        list = [];
        if (room.ramparts) list = list.concat(room.ramparts);
        if (room.constructedWalls) list = list.concat(room.constructedWalls);
    }
    const rampart = typeof STRUCTURE_RAMPART !== 'undefined' ? STRUCTURE_RAMPART : 'rampart';
    const wall = typeof STRUCTURE_WALL !== 'undefined' ? STRUCTURE_WALL : 'constructedWall';
    for (let i = 0; i < list.length; i++) {
        const structure = list[i];
        if (!structure || !structure.pos || !(structure.hits > 0)) continue;
        const type = structure.structureType;
        if (type !== rampart && type !== wall) continue;
        if (type === rampart && structure.my === false) continue;
        out.push({
            id: structure.id,
            x: structure.pos.x,
            y: structure.pos.y,
            hits: structure.hits,
            fortified: powerEffectTicks(structure, PWR_FORTIFY) > 0,
            _obj: structure,
        });
    }
    return out;
}

function hostileRows(room) {
    const list = (room && room.hostileCreeps) || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || !hostile.pos) continue;
        out.push({id: hostile.id, x: hostile.pos.x, y: hostile.pos.y, parts: hostile.body});
    }
    return out;
}

function fortifyStructure(room) {
    if (!room) return null;
    if (room._opFortT === Game.time) return room._opFort || null;
    room._opFortT = Game.time;
    room._opFort = null;
    const hostiles = hostileRows(room);
    if (!hostiles.length) return null;
    const bars = barrierRows(room);
    const pick = homeDefense.pickFortifyBarrier(hostiles, bars, homeDefense.RAMPART_BREACH_HITS);
    if (!pick) return null;
    for (let i = 0; i < bars.length; i++) {
        if (bars[i].id === pick.id) {
            room._opFort = bars[i]._obj;
            return room._opFort;
        }
    }
    return null;
}

function tryFortify(powerCreep, threat) {
    try {
        if (!(threat >= 3)) return false;
        if (!canUse(powerCreep, PWR_FORTIFY)) return false;
        const fortifyCost = (POWER_INFO[PWR_FORTIFY] && POWER_INFO[PWR_FORTIFY].ops) || 0;
        const tower = powerCreep.powers && powerCreep.powers[PWR_OPERATE_TOWER];
        const towerCost = tower && POWER_INFO[PWR_OPERATE_TOWER] && POWER_INFO[PWR_OPERATE_TOWER].ops || 0;
        if (powerCreep.ops < fortifyCost + towerCost) return false;
        const target = fortifyStructure(powerCreep.room);
        if (!target) return false;
        powerCreep.say('FORT', true);
        return abilitySwitch(powerCreep, PWR_FORTIFY, target);
    } catch (e) {
        return false;
    }
}

// Threat order is tower, fortify, shield, then operate-spawn. A quiet tick
// only shields a hurt operator who is off a rampart. Eco runs when this
// returns false, including the tick threatLevel goes back to 0.
function runDefense(powerCreep) {
    try {
        const threat = roomThreat(powerCreep);
        if (threat > 0) {
            if (tryTower(powerCreep)) return true;
            if (tryFortify(powerCreep, threat)) return true;
            if (tryShield(powerCreep, threat)) return true;
            if (trySpawn(powerCreep)) return true;
            return false;
        }
        return tryShield(powerCreep, 0);
    } catch (e) {
        return false;
    }
}

function doEcoWork(powerCreep, generalist) {
    if (runDefense(powerCreep)) return true;
    const threat = roomThreat(powerCreep) > 0;
    if (!threat && tryTower(powerCreep)) return true;
    if (!threat && trySpawn(powerCreep)) return true;
    if (tryOperatePower(powerCreep)) return true;
    if (trySource(powerCreep, pickRoomSource(powerCreep.room))) return true;
    if (tryExtensions(powerCreep)) return true;
    if (generalist && tryMineral(powerCreep)) return true;
    if (generalist && tryFactory(powerCreep)) return true;
    if (generalist && tryLab(powerCreep)) return true;
    return tryDepositOps(powerCreep);
}

function doLabWork(powerCreep, assigned) {
    if (runDefense(powerCreep)) return true;
    const threat = roomThreat(powerCreep) > 0;
    if (!threat && tryTower(powerCreep)) return true;
    if (tryLab(powerCreep)) return true;
    if (assigned && assigned !== powerCreep.room.name) {
        powerCreep.shibMove(new RoomPosition(25, 25, assigned), {range: 24});
        return true;
    }
    if (tryTerminal(powerCreep)) return true;
    if (!threat && trySpawn(powerCreep)) return true;
    if (tryExtensions(powerCreep)) return true;
    return tryDepositOps(powerCreep);
}

function doFactoryWork(powerCreep, assigned) {
    if (runDefense(powerCreep)) return true;
    const threat = roomThreat(powerCreep) > 0;
    if (!threat && tryTower(powerCreep)) return true;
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

function upgradePowers(powerCreep) {
    try {
        if (!canUpgrade(powerCreep)) return;
        const step = selectUpgradeStep(planFor(powerCreep), powerCreep.powers, powerCreep.level || 0, upgradeFrozen(powerCreep));
        if (step) upgradeSwitch(powerCreep, step.power);
    } catch (e) { /* a bad plan must not stall the operator */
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

function handleOpsInventory(powerCreep) {
    if (powerCreep.memory && powerCreep.memory._sh > Game.time) return false;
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
    powerCreep.shibMove(spawn, {range: 1});
    return true;
}

module.exports.handleRenew = handleRenew;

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
    if (!stayForWork && assigned && assigned !== powerCreep.room.name) {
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
