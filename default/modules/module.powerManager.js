/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

/**
 * Created by rober on 5/16/2017.
 */

const {roomCanProcessPower} = require('spawnFlow');
const {
    SPECIALTY_ECO,
    SPECIALTY_LAB,
    SPECIALTY_FACTORY,
    SPECIALTY_GENERALIST,
    getSparePowerLevels,
    getLowestMyOperator,
    operatorSpecialty,
    isEcoCover,
    needMoreEcoOperators,
    needMoreLabOperators,
    getRegenSourceOperatorForRoom,
    stationedOperatorsSpawnReady,
    defenseRankSummary,
} = require('powerSpec');
const operatorRole = require('powerRole.operator');
const {sortCreepsForMovement} = require('pathTraffic');

function hasFactoryPowerLevel(level) {
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my) continue;
        const power = c.powers && c.powers[PWR_OPERATE_FACTORY];
        if (power && power.level === level) return true;
        if (operatorSpecialty(c) === SPECIALTY_FACTORY && (c.memory.factoryLevel || 1) === level) return true;
    }
    return false;
}

function uncoveredFactoryLevel() {
    if (!MY_ROOMS) return 0;
    let best = 0;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const room = Game.rooms[MY_ROOMS[i]];
        const factory = room && room.factory;
        const level = factory && factory.level;
        if (!level) continue;
        if (hasFactoryPowerLevel(level)) continue;
        if (!best || level < best) best = level;
    }
    return best;
}

function getRoomPowerSpawn(room) {
    if (!room) return undefined;
    return room.powerSpawn;
}

function findSpawnForPowerCreep(powerCreep) {
    const destName = powerCreep.memory.destinationRoom;
    if (destName) {
        const destRoom = Game.rooms[destName];
        const destSpawn = destRoom && getRoomPowerSpawn(destRoom);
        if (destSpawn && destSpawn.isActive()) return destSpawn;
    }

    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room || !room.controller || room.controller.level < 8) continue;
        const spawn = getRoomPowerSpawn(room);
        if (spawn && spawn.isActive()) return spawn;
    }

    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room) continue;
        const spawn = getRoomPowerSpawn(room);
        if (spawn && spawn.isActive()) return spawn;
    }

    return _.find(Game.structures, s => (s.safeIsMy ? s.safeIsMy() : false) && s.structureType === STRUCTURE_POWER_SPAWN && (function () {
        try {
            return s.isActive();
        } catch (e) {
            return false;
        }
    })());
}

function nextOperatorSpec() {
    const sparePowerLevels = getSparePowerLevels();
    if (sparePowerLevels <= 5) return null;
    const lowestOperator = getLowestMyOperator();

    if (needMoreEcoOperators()) {
        if (lowestOperator.id && !stationedOperatorsSpawnReady()) return null;
        return {specialty: SPECIALTY_ECO};
    }

    if (lowestOperator.id && lowestOperator.level < 14) return null;

    if (needMoreLabOperators()) return {specialty: SPECIALTY_LAB};

    const factoryLevel = uncoveredFactoryLevel();
    if (factoryLevel) return {specialty: SPECIALTY_FACTORY, factoryLevel};

    return null;
}

function createOperator(spec) {
    if (!Memory._powerCreeps) Memory._powerCreeps = {nameSerial: 0};
    const specialty = spec && spec.specialty || SPECIALTY_ECO;
    for (let attempt = 0; attempt < 25; attempt++) {
        const name = 'operator_' + (++Memory._powerCreeps.nameSerial);
        if (PowerCreep.create(name, POWER_CLASS.OPERATOR) === OK) {
            const created = Game.powerCreeps[name];
            const pending = {specialty, factoryLevel: spec && spec.factoryLevel};
            Memory._powerCreeps.pending = Memory._powerCreeps.pending || {};
            Memory._powerCreeps.pending[name] = pending;
            if (created) {
                created.memory.specialty = specialty;
                if (specialty === SPECIALTY_FACTORY) {
                    created.memory.factoryLevel = spec.factoryLevel || 1;
                }
            }
            const extra = specialty === SPECIALTY_FACTORY ? (' T' + (spec.factoryLevel || 1)) : '';
            log.a('Created a ' + specialty + extra + ' operator named ' + name);
            return;
        }
    }
    log.e('Failed to create a power creep operator after 25 attempts.', 'POWER MANAGER: ');
}

module.exports.getSparePowerLevels = getSparePowerLevels;
module.exports.getLowestMyOperator = getLowestMyOperator;
module.exports.getRegenSourceOperatorForRoom = getRegenSourceOperatorForRoom;
module.exports.needMoreEcoOperators = needMoreEcoOperators;
module.exports.needMoreLabOperators = needMoreLabOperators;
module.exports.isEcoCover = isEcoCover;
module.exports.operatorSpecialty = operatorSpecialty;
module.exports.SPECIALTY_ECO = SPECIALTY_ECO;
module.exports.SPECIALTY_LAB = SPECIALTY_LAB;
module.exports.SPECIALTY_FACTORY = SPECIALTY_FACTORY;
module.exports.SPECIALTY_GENERALIST = SPECIALTY_GENERALIST;

function runPowerCreeps() {
    if (!Game.gpl || !Game.gpl.level) return;

    const sparePowerLevels = getSparePowerLevels();
    const lowestOperator = getLowestMyOperator();
    const spec = nextOperatorSpec();
    if (spec) createOperator(spec);

    if (!_.size(Game.powerCreeps)) return;

    const powerCreeps = sortCreepsForMovement(_.filter(Game.powerCreeps, c => c.my));
    for (const powerCreep of powerCreeps) {
        if (powerCreep.ticksToLive) {
            const powerCreepRole = powerCreep.className === 'operator'
                ? operatorRole
                : require('powerRole.' + powerCreep.className);
            try {
                if (!powerCreep.level && sparePowerLevels <= 0) {
                    powerCreep.suicide();
                    continue;
                }
                if (powerCreep.idle) {
                    if (powerCreep.className === 'operator' && operatorRole.handleRenew(powerCreep)) continue;
                    continue;
                }
                if (powerCreep.memory.fleeNukeTime && powerCreep.fleeNukeRoom()) continue;
                powerCreepRole.role(powerCreep);
            } catch (e) {
                const roomName = powerCreep.room ? powerCreep.room.name : 'unspawned';
                log.e(powerCreep.className + ' in ' + roomName + ': ' + (e && e.message || e));
                if (e && e.stack) log.d(e.stack);
            }
        } else if (!powerCreep.deleteTime) {
            if (!powerCreep.level && (sparePowerLevels <= 1 || (lowestOperator.id && lowestOperator.id !== powerCreep.id && lowestOperator.level < 11 && sparePowerLevels <= 11))) {
                powerCreep.delete();
            } else if (!powerCreep.spawnCooldownTime || powerCreep.spawnCooldownTime < Date.now()) {
                const spawn = findSpawnForPowerCreep(powerCreep);
                if (spawn) {
                    log.a('Spawned an operator in ' + roomLink(spawn.room.name));
                    powerCreep.spawn(spawn);
                }
            }
        }
    }
}

function processOwnedPowerSpawns() {
    const ratio = typeof POWER_SPAWN_ENERGY_RATIO === 'number' ? POWER_SPAWN_ENERGY_RATIO : 50;
    for (const r of MY_ROOMS) {
        const room = Game.rooms[r];
        if (!room) continue;
        const spawn = getRoomPowerSpawn(room);
        if (!spawn || !(spawn.store[RESOURCE_POWER] > 0) || (spawn.store[RESOURCE_ENERGY] || 0) < 50) continue;
        if (!roomCanProcessPower(room)) continue;
        const powerBefore = spawn.store[RESOURCE_POWER] || 0;
        if (spawn.processPower() !== OK) continue;
        if (!global.bumpEnergyExpense) continue;
        const used = powerBefore - (spawn.store[RESOURCE_POWER] || 0);
        global.bumpEnergyExpense('power', spawn.room.name, (used > 0 ? used : 1) * ratio);
    }
}

function defenseRows() {
    const rows = [];
    if (typeof Game === 'undefined' || !Game.powerCreeps) return rows;
    for (const name in Game.powerCreeps) {
        const creep = Game.powerCreeps[name];
        if (!creep || !creep.my) continue;
        const powers = creep.powers || {};
        const levelOf = (id) => (powers[id] && powers[id].level) || 0;
        rows.push({
            name: name,
            spec: operatorSpecialty(creep),
            level: creep.level || 0,
            tower: levelOf(typeof PWR_OPERATE_TOWER !== 'undefined' ? PWR_OPERATE_TOWER : 0),
            shield: levelOf(typeof PWR_SHIELD !== 'undefined' ? PWR_SHIELD : 0),
            fortify: levelOf(typeof PWR_FORTIFY !== 'undefined' ? PWR_FORTIFY : 0),
        });
    }
    return rows;
}

function defenseRankCounts() {
    return defenseRankSummary(defenseRows());
}

function powerReport() {
    try {
        const summary = defenseRankCounts();
        log.a(summary.line, 'POWER: ');
        return summary;
    } catch (e) {
        log.e('powerReport ' + (e && e.message || e), 'POWER: ');
        return null;
    }
}

if (typeof global !== 'undefined') global.powerReport = powerReport;
module.exports.powerReport = powerReport;
module.exports.defenseRankCounts = defenseRankCounts;

module.exports.powerControl = function () {
    // OPERATE_POWER first so the buff is on the spawn before processPower.
    runPowerCreeps();
    processOwnedPowerSpawns();
};
