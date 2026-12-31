/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {
    stableCreepInfoKey,
    maxBodyNonMoveParts,
    roomHasCriticalBuildSites,
    remoteSourcePadBuilt,
    harvesterWorkCapUnlocked,
    roomInSpawnRecovery,
    recoverySpawnEnergy,
    roomSpawnStarved,
    starveSpawnBudget,
} = require('bodyHelpers');
const {usableEnergyState} = require('spawnFlow');
const economic = require('bodyEconomic');
const remote = require('bodyRemote');
const military = require('bodyMilitary');
const siegeBoosts = require('bodySiegeBoosts');

let bodyCache = {};
let _bodyCacheTick = -1;
const BODY_CACHE_FLUSH = 50;

const INCOME_BODY_ROLES = {
    drone: true,
    stationaryHarvester: true,
    shuttle: true,
    hauler: true,
    remoteHarvester: true,
    upgrader: true,
};
const AVAILABLE_ENERGY_IDLE_TICKS = 30;

// Energy haulers can put into spawn and extensions. Batteries are not included.
// Below the extension cap, size to storage so a dry room can still spawn off
// the spawn's own regen instead of waiting on a body nothing can fill.
function liquidSpawnBudget(room) {
    const cap = (room && room.energyCapacityAvailable) || SPAWN_ENERGY_CAPACITY;
    if (!room || (!room.storage && !room.terminal)) return cap;
    const raw = room.rawEnergy || 0;
    if (raw >= cap) return cap;
    const regen = Math.min(cap, SPAWN_ENERGY_CAPACITY);
    return Math.max(regen, Math.min(cap, raw));
}

function shouldSpawnAtAvailableEnergy(room, role) {
    if (!room || !INCOME_BODY_ROLES[role]) return false;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    if (avail >= cap - 50) return false;
    if (avail < SPAWN_ENERGY_CAPACITY) return false;
    let last;
    try {
        last = require('spawnState').lastBuilt[room.name];
    } catch (e) {
        last = undefined;
    }
    // Wait for shuttles to refill unless the spawn has been sitting idle.
    if (!last || Game.time - last < AVAILABLE_ENERGY_IDLE_TICKS) return false;
    return true;
}

/**
 * Generates Creep Bodies.
 * @constructor
 * @param {int} level - Room energy level.
 * @param {string} role - The creeps role.
 * @param {object} room - The spawning room.
 * @param {object} creepInfo - Overall queue object.
 */
class ModuleBodyGenerator {
    constructor(level, role, room = undefined, creepInfo = undefined) {
        this.level = level;
        this.role = role;
        this.room = room;
        this.creepInfo = creepInfo;
        this.energyAmount = room.energyCapacityAvailable;
        const ei = this.room.energyInfo;
        this.spareIncome = (ei && ei.spareIncome) || 0;
        this.trend = (ei && ei.trend) || 0;
        this.upgraderDuty = (ei && typeof ei.upgraderDuty === 'number') ? ei.upgraderDuty : 1.0;
    }

    flowScale(minScale = 0.3, budget = 15) {
        const projected = this.spareIncome + this.trend * 50;
        const effective = Math.min(this.spareIncome, projected);
        // Negative/zero spare must shrink consumers below the healthy minScale.
        // A 0.5–0.75 floor is why rooms stay net-negative for a full creep life.
        if (!(effective > 0)) return Math.max(0.1, minScale * 0.33);
        return Math.max(minScale, Math.min(1.0, effective / budget));
    }

    setEnergyAmount() {
        const forced = this.creepInfo && this.creepInfo.other && this.creepInfo.other.spawnBudget;
        const capTo = (energy) => {
            let next = energy;
            if (forced > 0 && forced < next) next = forced;
            const cap = (this.room && this.room.energyCapacityAvailable) || next;
            return next > cap ? cap : next;
        };
        // SK mining is how an SK-only room recovers. A 300-energy recovery cap
        // hides the attacker body, so remotes spawn and the room stays starved.
        if (this.role === 'SKAttacker') {
            this.energyAmount = capTo(this.room.energyCapacityAvailable);
            return;
        }
        const operation = this.creepInfo && this.creepInfo.operation;
        const recovery = roomInSpawnRecovery(this.room, this.creepInfo);
        const starved = !operation && roomSpawnStarved(this.room);
        if (recovery && !operation) {
            let energy = recoverySpawnEnergy(this.room);
            // 834 in the bank should spawn a hauler that can refill, not another 3C.
            if (starved) energy = Math.max(energy, starveSpawnBudget(this.room));
            this.energyAmount = capTo(energy);
            return;
        }
        if (!this.creepInfo || !this.creepInfo.military) {
            this.energyAmount = this.room.energyCapacityAvailable;
            if (shouldSpawnAtAvailableEnergy(this.room, this.role)) {
                this.energyAmount = Math.min(this.energyAmount, this.room.energyAvailable);
            }
            if (starved) {
                this.energyAmount = Math.min(this.energyAmount, starveSpawnBudget(this.room));
            }
            // Fat remote haulers are a 1500-tick investment. liquidSpawnBudget
            // on empty storage used to cost-trim them to 2 CARRY, which then
            // occupied the source slot for a full life. A short bank still
            // has to spawn one the room can fill.
            // Support drones too (drone for another room): a liquid-budget trim
            // sent 350-energy drones to E43S9.
            const supportDrone = this.role === 'drone' && !!this.creepInfo && !!this.creepInfo.destination
                && this.creepInfo.destination !== this.room.name;
            if (supportDrone && !recovery && !starved) {
                // full capacity
            } else if (this.role !== 'remoteHauler' || recovery || starved) {
                this.energyAmount = Math.min(this.energyAmount, liquidSpawnBudget(this.room));
            }
            this.energyAmount = capTo(this.energyAmount);
        }
    }

    getCacheKey() {
        const trendBucket = Math.round(this.trend);
        const incomeBucket = Math.round(this.spareIncome);
        const dutyBucket = Math.round(this.upgraderDuty * 10);
        const energyState = usableEnergyState(this.room);
        const reboot = this.creepInfo && this.creepInfo.other && this.creepInfo.other.reboot;
        const rebootString = reboot ? 'reboot' : '';
        const recoveryString = roomInSpawnRecovery(this.room, this.creepInfo) ? 'rec' : '';
        let bootstrapFlag = '';
        if (this.role === 'drone' && roomHasCriticalBuildSites(this.room)) bootstrapFlag = 'crit';
        else if (this.role === 'shuttle') {
            const other = this.creepInfo && this.creepInfo.other;
            if ((other && other.haulUrgent) || roomHasCriticalBuildSites(this.room)) bootstrapFlag = 'crit';
        } else if (this.role === 'remoteHauler') {
            const sid = this.creepInfo && this.creepInfo.other && this.creepInfo.other.source;
            bootstrapFlag = remoteSourcePadBuilt(sid) ? 'pad' : 'drop';
        }
        return `${this.energyAmount}.${this.role}.${incomeBucket}.${trendBucket}.${dutyBucket}.${energyState}.${rebootString}.${recoveryString}.${bootstrapFlag}.${stableCreepInfoKey(this.creepInfo)}`;
    }

    buildRoleParts() {
        let result = economic.build(this.role, this);
        if (result !== undefined) return result;
        result = remote.build(this.role, this);
        if (result !== undefined) return result;
        result = military.build(this.role, this);
        if (result !== undefined) return result;
        return {};
    }

    generateBody() {
        if (_bodyCacheTick === -1 || Game.time - _bodyCacheTick >= BODY_CACHE_FLUSH) {
            _bodyCacheTick = Game.time;
            bodyCache = {};
        }

        this.setEnergyAmount();
        const cap = (this.room && this.room.energyCapacityAvailable) || this.energyAmount;
        if (this.energyAmount < cap) {
            this.energyAmount = Math.floor(this.energyAmount / 50) * 50;
        }

        const cacheKey = this.getCacheKey();
        if (bodyCache[cacheKey]) {
            const destBoosts = this.creepInfo && this.creepInfo.destination
                && Memory.targetRooms[this.creepInfo.destination]
                && Memory.targetRooms[this.creepInfo.destination].boosts;
            const listed = this.creepInfo && this.creepInfo.misc && this.creepInfo.misc.boosts;
            const mineralBody = destBoosts || (listed && (
                listed.includes(MOVE) || listed.includes(HEAL) || listed.includes(TOUGH)
            ));
            if (!mineralBody && this.bodyCost(bodyCache[cacheKey]) <= this.energyAmount) {
                return {body: bodyCache[cacheKey], info: this.creepInfo};
            }
        }

        if (this.creepInfo && this.creepInfo.body) {
            if (this.bodyCost(this.creepInfo.body) <= this.energyAmount) {
                const body = this.creepInfo.body;
                const moves = body.filter(p => p === MOVE).length;
                const others = body.length - moves;
                const needsMoveBoost = moves > 0 && others > moves;
                const hasMoveBoost = this.creepInfo.neededBoosts && this.creepInfo.neededBoosts.moveBoost;
                if (!needsMoveBoost || hasMoveBoost) {
                    return {body, info: this.creepInfo};
                }
            }
        }

        const built = this.buildRoleParts();
        if (built === false) return false;

        let {
            work, claim, carry, move, tough, attack, rangedAttack, heal, halfMove, moveFactor,
        } = built;

        // Longbows kite off-road (swamps, dest interiors). halfMove is a road
        // assumption — MOVE boosts use moveFactor, never this flag.
        if (['longbow', 'longbowSquad', 'testSquad', 'siegeDuo'].includes(this.role)) {
            halfMove = undefined;
        }
        const moveFatigue = (moveFactor && moveFactor > 1) ? moveFactor : 1;

        let bodyArray = [];

        const approxNonMove = (work || 0) + (carry || 0) + (claim || 0) + (attack || 0) + (rangedAttack || 0);
        const willHaveMoves = (typeof move === 'undefined' || move !== 0);
        if (willHaveMoves && approxNonMove > 0) {
            const maxNonMove = maxBodyNonMoveParts(halfMove, moveFatigue);
            if (approxNonMove > maxNonMove) {
                const scale = maxNonMove / approxNonMove;
                if (work) work = Math.max(1, Math.floor(work * scale));
                if (carry) carry = Math.max(1, Math.floor(carry * scale));
                if (claim) claim = Math.max(1, Math.floor(claim * scale));
                if (attack) attack = Math.max(1, Math.floor(attack * scale));
                if (rangedAttack) rangedAttack = Math.max(1, Math.floor(rangedAttack * scale));
            }
        }

        const addBodyParts = (count, part, array) => {
            count = Math.floor(count);
            if (count > 0) array.push(...Array(count).fill(part));
        };

        addBodyParts(work, WORK, bodyArray);
        addBodyParts(carry, CARRY, bodyArray);
        addBodyParts(claim, CLAIM, bodyArray);
        addBodyParts(rangedAttack, RANGED_ATTACK, bodyArray);
        addBodyParts(attack, ATTACK, bodyArray);

        const healArray = [];
        const toughArray = [];
        addBodyParts(heal, HEAL, healArray);
        addBodyParts(tough, TOUGH, toughArray);

        let moveArray = [];
        const autoMove = move !== 0 && !(move && move > 0);
        const rebuildMoves = () => {
            if (move === 0) {
                moveArray = [];
                return;
            }
            if (!autoMove) return;
            const nonMove = bodyArray.length + healArray.length + toughArray.length;
            const denom = moveFatigue > 1 ? moveFatigue : (halfMove ? 2 : 1);
            const moveParts = Math.ceil(nonMove / denom);
            moveArray = moveParts > 0 ? Array(moveParts).fill(MOVE) : [];
        };
        if (move !== 0) {
            if (!autoMove) {
                addBodyParts(move, MOVE, moveArray);
            } else {
                rebuildMoves();
            }
        }

        let i = 0;
        let currentCostBody = [...toughArray, ...moveArray, ...bodyArray, ...healArray];
        while (this.bodyCost(currentCostBody) > this.energyAmount && i < 50) {
            i++;
            if (bodyArray.length > 1) {
                if (bodyArray[bodyArray.length - 1] === CARRY && bodyArray.filter(p => p === WORK).length > 1) {
                    const wi = bodyArray.lastIndexOf(WORK);
                    if (wi >= 0) bodyArray.splice(wi, 1);
                    else bodyArray.pop();
                } else {
                    bodyArray.pop();
                }
            } else if (healArray.length > 1) {
                healArray.pop();
            } else if (toughArray.length) {
                toughArray.pop();
            } else if (healArray.length && bodyArray.length) {
                healArray.pop();
            } else {
                break;
            }
            rebuildMoves();
            currentCostBody = [...toughArray, ...moveArray, ...bodyArray, ...healArray];
        }

        if (this.role === 'stationaryHarvester') {
            const maxHarvesterWork = Math.max(1, Math.floor((this.energyAmount - BODYPART_COST[CARRY]) / BODYPART_COST[WORK]));
            const workCap = harvesterWorkCapUnlocked(this.room) ? maxHarvesterWork : 1;
            let wCount = bodyArray.filter(p => p === WORK).length;
            while (wCount > workCap && bodyArray.length > 1) {
                const wi = bodyArray.lastIndexOf(WORK);
                if (wi < 0) break;
                bodyArray.splice(wi, 1);
                wCount--;
            }
        }

        let generatedBody;
        if (['SKAttacker', 'powerAttacker', 'claimer', 'claimAttacker', 'reactorClaimer'].includes(this.role)) {
            generatedBody = [...toughArray, ...moveArray, ..._.shuffle(bodyArray), ...healArray];
        } else {
            generatedBody = [...toughArray, ..._.shuffle(bodyArray), ...moveArray, ...healArray];
        }

        // Damage walks the array from the front. HEAL is the tail, so a
        // 50-part cut must not slice it off. Drop MOVE and weapons first.
        while (generatedBody.length > 50) {
            let cut = -1;
            for (let p = generatedBody.length - 1; p >= 0; p--) {
                if (generatedBody[p] !== HEAL && generatedBody[p] !== TOUGH) {
                    cut = p;
                    break;
                }
            }
            if (cut < 0) break;
            generatedBody.splice(cut, 1);
        }

        // labTech walks the lab collar. A 0-MOVE body never drops fatigue
        // and is pulled (needsTow); a broken tow freezes it in place.
        if (this.role === 'labTech') {
            let moves = 0;
            for (let p = 0; p < generatedBody.length; p++) {
                if (generatedBody[p] === MOVE) moves++;
            }
            if (moves < 1) {
                if (generatedBody.length < 50
                    && this.bodyCost(generatedBody.concat([MOVE])) <= this.energyAmount) {
                    generatedBody.push(MOVE);
                } else return false;
            }
        }

        if (!generatedBody.length || this.bodyCost(generatedBody) > this.energyAmount) return false;

        bodyCache[cacheKey] = generatedBody;
        return {body: generatedBody, info: this.creepInfo};
    }

    bodyCost(body) {
        return body.reduce((cost, part) => cost + BODYPART_COST[part], 0);
    }

    checkForNeededHeal(exposureBodies, toughModifier, rangedParts, toughCount, moveFactor) {
        return siegeBoosts.checkForNeededHeal(this, exposureBodies, toughModifier, rangedParts, toughCount, moveFactor);
    }

    checkForNeededTough(squadSize, rangedCreep) {
        return siegeBoosts.checkForNeededTough(this, squadSize, rangedCreep);
    }
}

profiler.registerClass(ModuleBodyGenerator, 'BodyGenerator');
module.exports = ModuleBodyGenerator;

module.exports.closeTowerDump = siegeBoosts.closeTowerDump;
module.exports.getSiegeTowerDamage = siegeBoosts.getSiegeTowerDamage;
module.exports.getMaxSiegeHealParts = siegeBoosts.getMaxSiegeHealParts;
