/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Shared operator specialty constants and stock/coverage helpers.
 * Leaf module — powerManager and powerRole.operator both require this
 * so Screeps does not see a circular require at role load.
 */

const SPECIALTY_ECO = 'eco';
const SPECIALTY_LAB = 'lab';
const SPECIALTY_FACTORY = 'factory';
const SPECIALTY_GENERALIST = 'generalist';

function getSparePowerLevels() {
    if (!Game.gpl || !Game.gpl.level) return 0;
    return Game.gpl.level - (_.size(Game.powerCreeps) + _.sum(Game.powerCreeps, 'level'));
}

function getLowestMyOperator() {
    const mine = _.filter(Game.powerCreeps, c => c.my);
    if (!mine.length) return {id: null, level: 0};
    const lowest = _.min(mine, 'level');
    return lowest || {id: null, level: 0};
}

function operatorSpecialty(powerCreep) {
    return (powerCreep.memory && powerCreep.memory.specialty) || SPECIALTY_ECO;
}

function isEcoCover(powerCreep) {
    const spec = operatorSpecialty(powerCreep);
    return spec === SPECIALTY_ECO || spec === SPECIALTY_GENERALIST;
}

const SPAWN_READY_LEVEL = 3;
// Shared cap for the OPERATE_OBSERVER plan entry in every operator plan:
// the effect is binary (range lifted while live), so level 1 is enough.
const OPERATE_OBSERVER_MAX_LEVEL = 1;

let coverageTick = -1;
let coverageCache = {launch: [], process: [], all: []};
let processDestTick = -1;
let processDestCache = {ranked: [], unranked: []};

function isProcessCandidate(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (!room.terminal) return false;
    const spawn = room.powerSpawn;
    if (!spawn) return false;
    try {
        if (spawn.isActive && !spawn.isActive()) return false;
    } catch (e) { /* missing isActive */
    }
    return true;
}

function roomProcessScore(room) {
    const state = room.energyState || 0;
    const spare = (room.energyInfo && room.energyInfo.spareIncome) || 0;
    return -(state * 1000 + spare);
}

function getStationCoverage() {
    if (coverageTick === Game.time) return coverageCache;
    coverageTick = Game.time;
    const launch = [];
    const process = [];
    const all = [];
    const seen = {};
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let isLaunch = function () {
        return false;
    };
    try {
        isLaunch = require('module.colonyProfile').isLaunchRoom;
    } catch (e) { /* profile unavailable */
    }
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const room = Game.rooms[name];
        if (!room || !room.controller || !room.controller.my) continue;
        const launchRoom = !!isLaunch(room);
        const processRoom = isProcessCandidate(room);
        if (!launchRoom && !processRoom) continue;
        if (processRoom) process.push(name);
        if (launchRoom) launch.push(name);
        if (!seen[name]) {
            seen[name] = true;
            all.push(name);
        }
    }
    coverageCache = {launch, process, all};
    return coverageCache;
}

function operatePowerLevel(powerCreep) {
    const p = powerCreep.powers && powerCreep.powers[PWR_OPERATE_POWER];
    return (p && p.level) || 0;
}

function collectPowerProcessDests() {
    if (processDestTick === Game.time) return processDestCache;
    processDestTick = Game.time;
    const ranked = [];
    const rankedSeen = {};
    let unranked = null;
    let unrankedScore = Infinity;
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my || !isEcoCover(c) || !c.memory) continue;
        const dest = c.memory.destinationRoom || (c.room && c.room.name);
        if (!dest) continue;
        const room = Game.rooms[dest];
        if (!isProcessCandidate(room)) continue;
        const level = operatePowerLevel(c);
        const score = roomProcessScore(room);
        if (level >= 1) {
            if (!rankedSeen[dest]) {
                rankedSeen[dest] = true;
                ranked.push(dest);
            }
            continue;
        }
        if (unranked && !(score < unrankedScore || (score === unrankedScore && dest < unranked))) continue;
        unranked = dest;
        unrankedScore = score;
    }
    processDestCache = {ranked, unranked: unranked ? [unranked] : []};
    return processDestCache;
}

function getPowerProcessRoomNames() {
    const dests = collectPowerProcessDests();
    if (dests.ranked && dests.ranked.length) return dests.ranked;
    return dests.unranked || [];
}

function hasPowerOperator() {
    if (!getStationCoverage().process.length) return true;
    return collectPowerProcessDests().ranked.length > 0;
}

function isStationCoverageRoom(roomName) {
    if (!roomName) return false;
    const all = getStationCoverage().all;
    for (let i = 0; i < all.length; i++) {
        if (all[i] === roomName) return true;
    }
    return false;
}

function ecoOperatorCount() {
    let n = 0;
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my) continue;
        if (isEcoCover(c)) n++;
    }
    return n;
}

function spawnOperateLevel(powerCreep) {
    const p = powerCreep.powers && powerCreep.powers[PWR_OPERATE_SPAWN];
    return (p && p.level) || 0;
}

function stationedOperatorsSpawnReady() {
    if (ecoOperatorCount() === 0) return true;
    if (!hasPowerOperator()) return false;
    const stationed = [];
    const leftovers = [];
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my || !isEcoCover(c)) continue;
        const dest = c.memory && c.memory.destinationRoom;
        if (dest && isStationCoverageRoom(dest)) stationed.push(c);
        else leftovers.push(c);
    }
    const check = stationed.length ? stationed : leftovers;
    for (let i = 0; i < check.length; i++) {
        if (spawnOperateLevel(check[i]) < SPAWN_READY_LEVEL) return false;
    }
    return true;
}

function labOperatorCount() {
    let n = 0;
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my) continue;
        if (operatorSpecialty(c) === SPECIALTY_LAB) n++;
    }
    return n;
}

function producingBoostCount() {
    if (!MY_ROOMS) return 0;
    let n = 0;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const room = Game.rooms[MY_ROOMS[i]];
        if (room && room.memory && room.memory.producingBoost) n++;
    }
    return n;
}

function needMoreEcoOperators() {
    const coverage = getStationCoverage().all;
    if (!coverage.length) return false;
    return ecoOperatorCount() < coverage.length;
}

function needMoreLabOperators() {
    const producing = producingBoostCount();
    if (!producing) return false;
    return labOperatorCount() < Math.ceil(producing / 2);
}

/**
 * True while the observer carries an active PWR_OPERATE_OBSERVER effect,
 * which lifts the observer's range limit. Reads the live effect so the
 * limit returns as soon as the effect expires. An effect lingering with
 * ticksRemaining <= 0 is expired and does not lift the limit.
 */
function observerUnlimitedRange(observer) {
    if (!observer || !observer.effects || !observer.effects.length) return false;
    for (let i = 0; i < observer.effects.length; i++) {
        const effect = observer.effects[i];
        if (!effect) continue;
        if (effect.ticksRemaining !== undefined && effect.ticksRemaining <= 0) continue;
        if (effect.effect === PWR_OPERATE_OBSERVER || effect.power === PWR_OPERATE_OBSERVER) return true;
    }
    return false;
}

function getRegenSourceOperatorForRoom(roomName) {
    if (!roomName) return null;
    let best = null;
    let bestLevel = 0;
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my || !c.memory) continue;
        if (!isEcoCover(c)) continue;
        if (c.memory.destinationRoom !== roomName) continue;
        const regen = c.powers && c.powers[PWR_REGEN_SOURCE];
        if (!regen || !regen.level) continue;
        if (regen.level > bestLevel) {
            best = c;
            bestLevel = regen.level;
        }
    }
    return best;
}

module.exports = {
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
    getStationCoverage,
    isStationCoverageRoom,
    isProcessCandidate,
    getPowerProcessRoomNames,
    hasPowerOperator,
    stationedOperatorsSpawnReady,
    observerUnlimitedRange,
    SPAWN_READY_LEVEL,
    OPERATE_OBSERVER_MAX_LEVEL,
};

// Named-test entrypoint: the pre-commit runner lists this source file as a
// test, so running it directly with Node executes the regression harness.
// Shared harness: test/operateObserverRange.test.js, mapped by
// test/powerRole.operator.js and test/module.observerController.js.
// It sits after module.exports so anything the harness requires sees complete
// exports. In Screeps require.main is never this module, so this is inert there.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    require(require('path').join(__dirname, '..', '..', 'test', 'operateObserverRange.test.js'));
    process.exit(process.exitCode || 0);
}
