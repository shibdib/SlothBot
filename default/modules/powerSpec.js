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

// Rank-1 tower, shield, and fortify. They unlock at operator level 0.
// Three GPL per operator, spent before later eco ranks (spawn 4+, ops 4+,
// operate-power, extension 2+, regen). The spawn-3 mint gate still blocks
// those later ranks; it does not block these three. No combat operator.
function defensiveSteps() {
    return [
        {power: PWR_OPERATE_TOWER, max: 1},
        {power: PWR_SHIELD, max: 1},
        {power: PWR_FORTIFY, max: 1},
    ];
}

function isDefensiveStep(step) {
    if (!step || !(step.max <= 1)) return false;
    return step.power === PWR_OPERATE_TOWER
        || step.power === PWR_SHIELD
        || step.power === PWR_FORTIFY;
}

function ecoPlan() {
    return [
        {power: PWR_GENERATE_OPS, max: 3},
        {power: PWR_OPERATE_SPAWN, max: SPAWN_READY_LEVEL},
        {power: PWR_OPERATE_EXTENSION, max: 1},
    ].concat(defensiveSteps(), [
        {power: PWR_GENERATE_OPS, max: 5},
        {power: PWR_OPERATE_SPAWN, max: 5},
        {power: PWR_OPERATE_POWER, max: 5},
        {power: PWR_OPERATE_EXTENSION, max: 5},
        {power: PWR_REGEN_SOURCE, max: 5},
    ]);
}

function labPlan() {
    return [
        {power: PWR_GENERATE_OPS, max: 2},
        {power: PWR_OPERATE_LAB, max: 2},
    ].concat(defensiveSteps(), [
        {power: PWR_GENERATE_OPS, max: 5},
        {power: PWR_OPERATE_LAB, max: 5},
        {power: PWR_OPERATE_EXTENSION, max: 4},
        {power: PWR_OPERATE_TERMINAL, max: 5},
        {power: PWR_OPERATE_SPAWN, max: 4},
    ]);
}

function factoryPlan(target) {
    const level = target > 0 ? target : 1;
    return [
        {power: PWR_GENERATE_OPS, max: 2},
        {power: PWR_OPERATE_FACTORY, max: Math.min(1, level)},
    ].concat(defensiveSteps(), [
        {power: PWR_GENERATE_OPS, max: 5},
        {power: PWR_OPERATE_FACTORY, max: level},
        {power: PWR_OPERATE_TERMINAL, max: 5},
        {power: PWR_OPERATE_EXTENSION, max: 4},
        {power: PWR_OPERATE_STORAGE, max: 5},
    ]);
}

function generalistPlan() {
    return [
        {power: PWR_GENERATE_OPS, max: 2},
        {power: PWR_OPERATE_EXTENSION, max: 2},
    ].concat(defensiveSteps(), [
        {power: PWR_GENERATE_OPS, max: 5},
        {power: PWR_OPERATE_EXTENSION, max: 4},
        {power: PWR_REGEN_SOURCE, max: 5},
        {power: PWR_REGEN_MINERAL, max: 3},
        {power: PWR_OPERATE_LAB, max: 5},
    ]);
}

function planFor(powerCreep) {
    const spec = operatorSpecialty(powerCreep);
    if (spec === SPECIALTY_LAB) return labPlan();
    if (spec === SPECIALTY_FACTORY) {
        const target = powerCreep.memory && powerCreep.memory.factoryLevel;
        return factoryPlan(target || 1);
    }
    if (spec === SPECIALTY_GENERALIST) return generalistPlan();
    return ecoPlan();
}

function stepReady(powers, creepLevel, step) {
    if (!step) return false;
    const table = typeof POWER_INFO !== 'undefined' ? POWER_INFO : null;
    const info = table && table[step.power];
    if (!info || !info.level) return false;
    const known = powers && powers[step.power];
    const current = (known && known.level) || 0;
    if (current >= step.max) return false;
    const required = info.level[current];
    return creepLevel >= required;
}

// Frozen operators may only take a defensive rank. Everyone else takes the
// first ready step, which is defense once the early eco caps are filled.
function selectUpgradeStep(plan, powers, creepLevel, frozen) {
    const steps = plan || [];
    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (frozen && !isDefensiveStep(step)) continue;
        if (stepReady(powers, creepLevel, step)) return step;
    }
    return null;
}

function ecoUpgradeFrozen(spec, spawnLevel, moreEcos, powerOnline) {
    if (spec !== SPECIALTY_ECO && spec !== SPECIALTY_GENERALIST) return false;
    if (!moreEcos || !powerOnline) return false;
    return spawnLevel >= SPAWN_READY_LEVEL;
}

function labUpgradeFrozen(spec, level, moreLabs) {
    return spec === SPECIALTY_LAB && level >= 11 && !!moreLabs;
}

function upgradeFrozen(powerCreep) {
    if (!powerCreep) return false;
    const spec = operatorSpecialty(powerCreep);
    const spawn = powerCreep.powers && powerCreep.powers[PWR_OPERATE_SPAWN];
    const spawnLevel = (spawn && spawn.level) || 0;
    if (ecoUpgradeFrozen(spec, spawnLevel, needMoreEcoOperators(), hasPowerOperator())) return true;
    if (spec === SPECIALTY_LAB && labUpgradeFrozen(spec, powerCreep.level || 0, needMoreLabOperators())) return true;
    return false;
}

function defensivePending(powerCreep) {
    if (!powerCreep || (powerCreep.level || 0) >= 25) return false;
    return !!selectUpgradeStep(planFor(powerCreep), powerCreep.powers, powerCreep.level || 0, true);
}

// Lowest operator who may spend a level. A frozen creep that still needs
// tower, shield, or fortify stays in the list. A frozen creep that already
// has them is skipped, so the next operator can take those ranks.
function pickUpgradeFocus(rows) {
    let best = null;
    const list = rows || [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || row.level >= 25) continue;
        if (row.frozen && !row.defense) continue;
        if (!best || row.level < best.level || (row.level === best.level && String(row.name) < String(best.name))) {
            best = row;
        }
    }
    return best;
}

let upgradeRowTick = -1;
let upgradeRowCache = null;

function upgradeRows() {
    if (typeof Game === 'undefined' || !Game || !Game.powerCreeps) return [];
    if (upgradeRowTick === Game.time) return upgradeRowCache || [];
    upgradeRowTick = Game.time;
    const rows = [];
    for (const name in Game.powerCreeps) {
        const c = Game.powerCreeps[name];
        if (!c || !c.my) continue;
        const frozen = upgradeFrozen(c);
        rows.push({
            id: c.id,
            name: name,
            level: c.level || 0,
            frozen: frozen,
            defense: !!(frozen && defensivePending(c)),
        });
    }
    upgradeRowCache = rows;
    return rows;
}

function canUpgrade(powerCreep) {
    if (!powerCreep || getSparePowerLevels() === 0 || (powerCreep.level || 0) >= 25) return false;
    const focus = pickUpgradeFocus(upgradeRows());
    return !!(focus && focus.name === powerCreep.name);
}

// Live INTEL[room].threatLevel. Clears the tick hostiles leave, so eco
// resumes that tick. Not the 200-tick decay line, and not responseNeeded.
function liveThreatLevel(intel) {
    return (intel && intel.threatLevel) || 0;
}

function defenseRankSummary(rows) {
    const list = rows || [];
    let tower = 0;
    let shield = 0;
    let fortify = 0;
    const parts = [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row) continue;
        if (row.tower > 0) tower++;
        if (row.shield > 0) shield++;
        if (row.fortify > 0) fortify++;
        const have = [];
        if (row.tower > 0) have.push('tower' + row.tower);
        if (row.shield > 0) have.push('shield' + row.shield);
        if (row.fortify > 0) have.push('fort' + row.fortify);
        parts.push((row.name || '?') + ' ' + (row.spec || 'eco') + ' L' + (row.level || 0)
            + ' def=' + (have.length ? have.join(',') : 'none'));
    }
    const n = parts.length;
    const counts = tower + '/' + n + ' tower, ' + shield + '/' + n + ' shield, ' + fortify + '/' + n + ' fort';
    const line = (parts.join(' | ') || 'no operators') + ' [' + counts + ']';
    return {tower: tower, shield: shield, fortify: fortify, n: n, line: line};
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
    ecoPlan,
    labPlan,
    factoryPlan,
    generalistPlan,
    planFor,
    isDefensiveStep,
    selectUpgradeStep,
    ecoUpgradeFrozen,
    labUpgradeFrozen,
    upgradeFrozen,
    pickUpgradeFocus,
    canUpgrade,
    liveThreatLevel,
    defenseRankSummary,
    getStationCoverage,
    isStationCoverageRoom,
    isProcessCandidate,
    getPowerProcessRoomNames,
    hasPowerOperator,
    stationedOperatorsSpawnReady,
    SPAWN_READY_LEVEL,
};
