/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */
const profiler = require("tools.profiler");
const {warehouseAmount, warehouseEmpireAmount, getRoomKeepAmount} = require('termKeep');
// No powerPlan require here: LabManager runs for every room every tick and
// isProductionOutputLab is its hottest lab check. PR714 added a cross-module
// labFlagBlocked() call there; inlining the identical flag check below
// avoids that per-lab call (and loading powerPlan from this module).
const {
    empireStockFilled,
    soonestReactionCooldown,
    chainUses,
    keepMakingPrecursor,
    planHubSetup,
    claimExpired,
    isSlowReaction,
    chooseReagentPair,
    secondReagentPair,
    SPIN_REAGENT_CAP,
} = require('module.reactionPlan');
const runNext = {};
const lastClean = {};
const goOverCap = {};
const productionTracker = {};
// Empire totals are one storage/terminal walk. Reuse them for a short window
// so a reaction tick does not rescan 25 rooms. A few extra batches past the
// cutoff are cheaper than the walk.
const EMPIRE_AMOUNT_TTL = 25;
let empireAmountTick = -1;
let empireAmountBag = null;
const INPUT_STOP_RATIO = 0.25;
const STALL_GRACE = CREEP_LIFE_TIME;
const WORKING_STOCK = 6000;
const REACTION_RANGE = 2;
const GO_OVER_CAP_MULT = 2;
// Resume cooking only after empire stock falls this far below the halt cutoff
// so a batch that lands on the cutoff does not start/halt every tick.
const STOCK_RESUME_RATIO = 0.9;
// A cook waiting on reagents that are not in the room is re-judged this often
// instead of every terminal cooldown (that re-plan was ~15 of 20 lab CPU with
// 12 rooms holding dry recipes for up to ~143k ticks).
const DRY_RECHECK = 100;
// A wait this old has shown the inputs are not coming, whatever the empire
// total says (9 rooms waited ~143k ticks on 1,771 UL that never shipped).
// 3000 let dry L-chains sit for a full creep life; 500 drops them on the
// next recheck once exportable supply is still missing.
const DRY_MAX_AGE = 500;
// A dropped recipe is not picked again in that room for this long. The full
// TTL holds even if its reagents return, so a same-tick re-pick cannot happen.
const DEAD_TTL = 1000;
const DRY_STUCK_AGE = 1000;
// A cook with no busy lab and an empty hub for this long is stuck. The
// watchdog drops it so the governor can reassign.
const IDLE_COOK_TICKS = 300;
// Memory keys a non-combat worker uses to park, hold a rampart, or wait for a
// boost. They are requests, so an idle worker has them cleared (boostClaim
// releaseIdleWorkers) instead of being held forever.
const IDLE_HOLD_FLAGS = ['parked', 'holdPosition', 'rampartHold', 'boostWait'];
let deadDrops = 0;
let cookingTick = -1;
let cookingSet = null;
// One terminal send. The cook stays put until reagents can arrive.
function reagentShipWait() {
    if (typeof TERMINAL_COOLDOWN === 'number' && TERMINAL_COOLDOWN > 0) return TERMINAL_COOLDOWN;
    return 20;
}

let uniqueBoostList = null;

function namedBoost(key, fallback) {
    if (typeof global !== 'undefined' && global[key]) return global[key];
    return fallback;
}

// Same combat order siegeReserve cooks ahead of upgrade. Kept here so the
// nuker floor can see a short chain without changing the governor's list.
function combatLeadNames(siege) {
    if (siege && siege.combatLeadList) return siege.combatLeadList();
    return [
        namedBoost('RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE', 'XLHO2'),
        namedBoost('RESOURCE_CATALYZED_GHODIUM_ALKALIDE', 'XGHO2'),
        namedBoost('RESOURCE_CATALYZED_KEANIUM_ALKALIDE', 'XKHO2'),
        namedBoost('RESOURCE_CATALYZED_UTRIUM_ACID', 'XUH2O'),
        namedBoost('RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE', 'XZHO2'),
        namedBoost('RESOURCE_CATALYZED_ZYNTHIUM_ACID', 'XZH2O'),
    ];
}

function uniqueProduceBoosts() {
    if (uniqueBoostList && uniqueBoostList.length) return uniqueBoostList;
    const used = new Set();
    if (typeof BASE_COMPOUNDS !== 'undefined') {
        for (let i = 0; i < BASE_COMPOUNDS.length; i++) used.add(BASE_COMPOUNDS[i]);
    }
    if (typeof BOOST_USE !== 'undefined' && BOOST_USE) {
        for (const key in BOOST_USE) {
            const tiers = BOOST_USE[key];
            if (!tiers) continue;
            for (let i = 0; i < tiers.length; i++) used.add(tiers[i]);
        }
    }
    uniqueBoostList = [...used];
    return uniqueBoostList;
}

function labHasLiveBoostClaim(lab) {
    return require('module.boostClaim').isLocked(lab && lab.memory, lab && lab.room && lab.room.name);
}

let labRoleApi = null;
let labRoleMissing = false;
function roomLabRole(room) {
    if (labRoleMissing) return 'cook';
    if (!labRoleApi) {
        try {
            labRoleApi = require('module.labRole');
        } catch (e) {
            labRoleMissing = true;
            return 'cook';
        }
    }
    return labRoleApi.labRoleOf(room);
}

function clearStaleBoostClaim(mem) {
    require('module.boostClaim').clearClaim(mem);
}

function activeLabs(room) {
    if (room._activeLabsTick === Game.time) return room._activeLabs;
    const labs = room.labs || [];
    const out = [];
    for (let i = 0; i < labs.length; i++) {
        if (labs[i] && labs[i].isActive()) out.push(labs[i]);
    }
    room._activeLabsTick = Game.time;
    room._activeLabs = out;
    return out;
}

class LabManager {
    constructor(room) {
        this.primaryLabs = {};
        this.room = room;
        this.hub = null;
    }

    run(room) {
        if (!room.labs.length) return;

        const idle = !room.memory.producingBoost && runNext[room.name] && runNext[room.name] > Game.time;
        if (idle && !room.memory.dangerousAttack) {
            if (!lastClean[room.name] || lastClean[room.name] + 100 < Game.time) {
                const idleLabs = activeLabs(room);
                if (idleLabs.length) this.cleanLabs(idleLabs);
                lastClean[room.name] = Game.time;
            }
            return;
        }

        const labs = activeLabs(room);
        if (!labs.length) return;

        if (!lastClean[room.name] || lastClean[room.name] + 100 < Game.time) {
            this.cleanLabs(labs);
            lastClean[room.name] = Game.time;
        }

        if (roomLabRole(room) === 'boost') {
            if (room.memory.producingBoost) this.stopBoostCook(room, labs);
            return;
        }

        this.hub = this.getLabHub(room);
        this.anchor = this.hub;

        if (room.memory.dangerousAttack || room.memory.evacuate) {
            this.pauseProduction(room, room.memory.evacuate ? 'Room evacuating.' : 'Room under attack.');
            return;
        }
        this.resumeProduction(room);
        this.markUnboostLab(room, labs);

        if (room.memory.producingBoost) {
            // Dry cook: reagents are not here. Sleep between rechecks and drop
            // the recipe when its inputs exist nowhere / never arrive.
            if (this.dryHold(room, labs)) return;
            if (this.idleCookWatchdog(room, labs)) return;
            // A slow cook may hand the reagents to the other pair before the
            // cooldown sleep, so the labs that just reacted are not stuck as
            // outputs. A live boost claim keeps the anchor hub.
            this.syncReagentPair(room, labs);
            // Output labs cannot finish while they are on cooldown. The stop
            // and retarget scans wait for the tick a lab can actually react.
            if (room._labWaitUntil > Game.time) return;
            const wait = this.soonestOutputCooldown(room, labs);
            if (wait > 0) {
                room._labWaitUntil = Game.time + wait - 1;
                return;
            }
            this.retargetIfInvalid(room, labs);
            const stop = this.shouldStopProduction(room, labs);
            if (stop) {
                if (stop.chain) {
                    this.haltRecipe(room, stop.reason);
                    this.manageBoostProduction(room, labs);
                } else {
                    this.stopProduction(room, stop.reason);
                    runNext[room.name] = Game.time + 15;
                    return;
                }
            }
        }

        if (!room.memory.producingBoost) {
            if (!runNext[room.name] || runNext[room.name] < Game.time) {
                this.manageBoostProduction(room, labs);
            }
            if (!room.memory.producingBoost) {
                if (!runNext[room.name] || runNext[room.name] <= Game.time) {
                    runNext[room.name] = Game.time + 15;
                }
                return;
            }
        }

        this.manageActiveLabs(room, labs);
    }

    manageBoostProduction(room, labs) {
        if (!this.hub || this.hub.length < 2) return;
        const hubIds = this.primaryLabs[room.name];
        if (!hubIds) return;

        const secondaryLabs = labs.filter(lab => !hubIds.includes(lab.id));
        if (!secondaryLabs.length) return;

        const boost = this.findBoostToProduce(room);
        if (boost) this.setupProduction(this.hub, boost, room);

        // E43S23: hub already held L+H (itemNeeded L/H) for assigned LH, but
        // tryPriority returned a dry heal target (staging short of XLHO2)
        // and setupProduction no-op'd on empireStockWouldSkip(XLHO2). The
        // picker never fell through to LH, producingBoost stayed unset, and
        // the loaded hub sat idle. If the hub can react the assignment now
        // and empire stock would not skip it, start that cook.
        if (!room.memory.producingBoost) {
            const assignedRaw = this.assignedTarget(room);
            // A recipe dropped as dead is not restarted from a loaded hub.
            const assigned = assignedRaw && !this.isDeadRecipe(room, assignedRaw) ? assignedRaw : null;
            if (assigned && BOOST_COMPONENTS[assigned]
                && !this.empireStockWouldSkip(room, assigned)
                && this.hubReadyForRecipe(room, assigned)) {
                this.setupProduction(this.hub, assigned, room);
            }
        }
    }

    manageActiveLabs(room, labs) {
        if (!this.hub) this.hub = this.getLabHub(room);
        if (!this.hub || this.hub.length < 2) {
            this.stopProduction(room, 'Hub labs missing.');
            return;
        }

        const producingBoost = room.memory.producingBoost;
        const hubIds = this.primaryLabs[room.name];
        const structMem = room.memory._structureMemory;
        for (const lab of this.hub) {
            const mem = lab && structMem && structMem[lab.id];
            if (!mem || !mem.itemNeeded) {
                this.setupProduction(this.hub, producingBoost, room);
                break;
            }
        }

        const secondaryLabs = labs.filter(lab => this.isReadyReactionSecondary(lab, hubIds, structMem, producingBoost));

        for (const target of secondaryLabs) {
            const result = target.runReaction(this.hub[0], this.hub[1]);
            if (result === OK) {
                productionTracker[this.room.name] = Game.time;
            }
        }
    }

    shouldStopProduction(room, labs) {
        const boost = room.memory.producingBoost;
        if (!boost) return null;

        const cutoff = this.getProductionCutoff(boost);
        if (warehouseAmount(room, boost) >= cutoff) {
            return {reason: 'Boost cap reached.', chain: true};
        }
        // A room that keeps this boost (launch combat T3, core everything
        // else) fills its own cutoff. Other rooms stop once the empire has
        // that much, unless a priority goal still needs a local working batch.
        if (this.empireStockWouldHalt(room, boost)) {
            return {reason: 'Empire stock filled.', chain: true};
        }

        if (!this.hub || this.hub.length < 2) {
            return {reason: 'Hub labs missing.', chain: false};
        }

        if (!this.inputsStillViable(room, boost)) {
            return {reason: 'Input exhausted.', chain: true};
        }

        if (productionTracker[this.room.name] && productionTracker[this.room.name] + STALL_GRACE < Game.time) {
            if (!this.hasProductionOutput(room, labs)) {
                productionTracker[this.room.name] = Game.time;
                return null;
            }
            return {reason: 'Production stalled — time limit reached.', chain: true};
        }

        return null;
    }

    pauseProduction(room, reason) {
        const boost = room.memory.producingBoost;
        if (!boost) return;
        if (!room.memory.labProductionPaused) {
            room.memory.labProductionPaused = {boost, reason, since: Game.time};
        }
    }

    resumeProduction(room) {
        const paused = room.memory.labProductionPaused;
        if (!paused) return;

        if (!room.memory.producingBoost) {
            if (this.empireStockWouldSkip(room, paused.boost)) {
                delete room.memory.labProductionPaused;
                return;
            }
            room.memory.producingBoost = paused.boost;
            if (this.hub && this.hub.length >= 2) {
                const structMem = room.memory._structureMemory;
                const needsSetup = this.hub.some(lab => {
                    const mem = lab && structMem && structMem[lab.id];
                    return !mem || !mem.itemNeeded;
                });
                if (needsSetup) this.setupProduction(this.hub, paused.boost, room);
            }
            productionTracker[this.room.name] = Game.time;
            delete runNext[room.name];
            log.a(`${roomLink(room.name)} resuming production of ${paused.boost} (${paused.reason || 'paused'}).`);
        }
        delete room.memory.labProductionPaused;
    }

    isValidProductionTarget(room, boost) {
        if (!boost || !BOOST_COMPONENTS[boost]) return false;
        if (warehouseAmount(room, boost) >= this.getProductionCutoff(boost)) return false;
        return this.inputsStillViable(room, boost);
    }

    // Refresh the reagent wait so a dry cook is not swapped for another dry
    // cook on the next pass. inputsStillViable treats the wait as still viable.
    holdCook(room, boost) {
        if (!room || !boost) return;
        const wait = reagentShipWait();
        const waiting = room.memory.labProductionWaiting;
        if (waiting && waiting.boost === boost && waiting.until > Game.time) return;
        room.memory.labProductionWaiting = {
            boost: boost,
            since: (waiting && waiting.boost === boost && waiting.since) || Game.time,
            until: Game.time + wait,
        };
    }

    // A creep is on a lab, or a wave hold is staged in this room. Flipping
    // the hub pair then makes lab tech haul the boost into storage.
    productionHeldForBoost(room, labs) {
        const list = labs || [];
        for (let i = 0; i < list.length; i++) {
            if (labHasLiveBoostClaim(list[i])) return true;
        }
        const hold = typeof Memory !== 'undefined' && Memory._boostHold;
        if (!hold || hold.room !== room.name || !hold.need) return false;
        // siegeReserve.HOLD_TICKS. Kept local so a reaction tick does not
        // pull the siege module.
        return (Game.time || 0) - (hold.tick || 0) < 3000;
    }

    // Compounds the wave plan could not ship. A hold by itself still
    // keeps the current cook (tough stays on the hub while heal is pulled).
    // produce is the list that must actually start, ahead of LHO2.
    holdCookTarget(room) {
        const hold = typeof Memory !== 'undefined' && Memory._boostHold;
        if (!hold || !room || hold.room !== room.name) return null;
        const produce = hold.produce || [];
        if (!produce.length) return null;
        const ordered = produce.slice();
        ordered.sort((a, b) => (warehouseAmount(room, a) || 0) - (warehouseAmount(room, b) || 0));
        for (let i = 0; i < ordered.length; i++) {
            const res = ordered[i];
            if ((warehouseAmount(room, res) || 0) > 0 && this.empireAmount(res) >= (hold.need && hold.need[res] || 0)) continue;
            const made = this.findProducible(room, res, false, false);
            if (made) return made;
            return res;
        }
        return null;
    }

    retargetIfInvalid(room, labs) {
        const current = room.memory.producingBoost;
        // LHO2 used to stay on the hub for the whole hold, including while
        // the hold's unmet mineral was XZH2O and no lab ever held it.
        const gap = this.holdCookTarget(room);
        if (gap && current && gap !== current && !chainUses(BOOST_COMPONENTS, gap, current)) {
            const before = current;
            this.setupProduction(this.hub, gap, room);
            if (room.memory.producingBoost === gap && before !== gap) {
                log.a(`${roomLink(room.name)} cooking ${gap} for the boost hold instead of ${before}.`);
                return;
            }
        }
        if (!room.memory.producingBoost || this.isValidProductionTarget(room, room.memory.producingBoost)) return;

        const hubIds = this.primaryLabs[room.name];
        if (!this.hub || this.hub.length < 2 || !hubIds || !labs.some(lab => !hubIds.includes(lab.id))) return;

        const stockFull = warehouseAmount(room, current) >= this.getProductionCutoff(current);
        // A live claim or a wave hold keeps this recipe. The alternative is
        // not started until the boost lab is free.
        if (this.productionHeldForBoost(room, labs)) {
            this.holdCook(room, current);
            return;
        }

        // The governor moved this room onto a different chain. A precursor of
        // the new assignment is already the right step, so leave that cook.
        // The reagent-send hold still wins for one terminal cooldown.
        // A dry assignment does not replace a dry cook — that ping-pongs
        // the hub pair every terminal cooldown.
        const assigned = this.assignedTarget(room);
        if (assigned && current && assigned !== current
            && !this.isDeadRecipe(room, assigned)
            && !chainUses(BOOST_COMPONENTS, assigned, current)) {
            const waiting = room.memory.labProductionWaiting;
            const holding = waiting && waiting.boost === current && waiting.until > Game.time;
            const assignedReady = this.checkForInputs(room, assigned);
            if (!holding && warehouseAmount(room, assigned) < this.getProductionCutoff(assigned)
                && (assignedReady || stockFull)
                && !this.empireStockWouldSkip(room, assigned)) {
                this.noteAssignment(room, assigned);
                this.setupProduction(this.hub, assigned, room);
                return;
            }
        }

        const next = this.findBoostToProduce(room);
        if (!next || next === current || (!stockFull && !this.checkForInputs(room, next))) {
            if (!stockFull) this.holdCook(room, current);
            return;
        }

        log.a(`${roomLink(room.name)} retargeting ${current} → ${next} (current target no longer viable).`);
        this.setupProduction(this.hub, next, room);
    }

    haltRecipe(room, message) {
        const boost = room.memory.producingBoost;
        log.a(`${roomLink(room.name)} halting ${boost || 'production'}. ${message || ''}`);
        room.memory.producingBoost = undefined;
        productionTracker[this.room.name] = undefined;
        delete room._labWaitUntil;
        delete runNext[room.name];
        delete room.memory.labProductionWaiting;
        delete room.memory.labProductionPaused;
        room._boostPickTick = undefined;
        room._boostPick = undefined;
    }

    stopProduction(room, message) {
        this.haltRecipe(room, message);
        if (this.hub) {
            for (const lab of this.hub) {
                if (!lab) continue;
                const mem = lab.memory;
                if (mem) mem.itemNeeded = undefined;
            }
        }
    }

    // Boost-only rooms never cook. Drop reagent marks so claims can take the
    // labs; do not look up a hub pair (those rooms have no input/output roles).
    stopBoostCook(room, labs) {
        this.stopProduction(room, 'boost-only room');
        const structMem = room.memory && room.memory._structureMemory;
        const list = labs || room.labs || [];
        for (let i = 0; i < list.length; i++) {
            const lab = list[i];
            if (!lab) continue;
            if (lab.memory && lab.memory.itemNeeded) lab.memory.itemNeeded = undefined;
            if (structMem && structMem[lab.id] && structMem[lab.id].itemNeeded) {
                structMem[lab.id].itemNeeded = undefined;
            }
        }
    }

    getInputStartThreshold(room, resource) {
        if (BASE_MINERALS.includes(resource)) return REACTION_AMOUNT * 0.1;
        return Math.max(REACTION_AMOUNT * 0.05, 50 * room.level);
    }

    getInputStopThreshold(room, resource) {
        return Math.floor(this.getInputStartThreshold(room, resource) * INPUT_STOP_RATIO);
    }

    getWorkingStock(boost) {
        return Math.min(this.getProductionCutoff(boost), WORKING_STOCK);
    }

    // Same fill rule the halt check uses. Picker passes a resume ratio so a
    // compound that just hit the cutoff is not selected again next tick.
    empireStockWouldHalt(room, boost, resumeRatio = 1) {
        if (!room || !boost || goOverCap[room.name]) return false;
        if (this.assignedTarget(room) === boost) return false;
        const cutoff = this.getProductionCutoff(boost);
        if (!(cutoff > 0) || getRoomKeepAmount(room, boost) >= cutoff) return false;
        const threshold = cutoff * (resumeRatio > 0 && resumeRatio < 1 ? resumeRatio : 1);
        if (!empireStockFilled(this.empireAmount(boost), threshold)) return false;
        const local = warehouseAmount(room, boost);
        return local >= this.getWorkingStock(boost) || !this.precursorNeeded(room, boost);
    }

    empireStockWouldSkip(room, boost) {
        return this.empireStockWouldHalt(room, boost, STOCK_RESUME_RATIO);
    }

    getAvailableInput(room, resource) {
        let amount = warehouseAmount(room, resource);
        // warehouseBag skips labs until _structuresByType is filled this tick.
        // Hub reagents already loaded for the cook must still count, or
        // checkForInputs sees only storage and a loaded hub looks empty.
        const labsFilled = !!(room._structuresByType && room._structuresByType._allFilled
            && room._structuresByType_ts === Game.time);
        if (!labsFilled && this.hub) {
            for (let i = 0; i < this.hub.length; i++) {
                const lab = this.hub[i];
                amount += (lab && lab.store && lab.store[resource]) || 0;
            }
        }
        const factory = room.factory;
        if (factory && factory.store) {
            const producing = factory.memory && factory.memory.producing;
            const commodity = producing && COMMODITIES[producing];
            if (commodity && commodity.components[resource]) {
                amount -= factory.store[resource] || 0;
            }
        }
        const structMem = room.memory._structureMemory;
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            const mem = structMem && structMem[lab.id];
            if (mem && mem.neededBoost === resource) amount -= lab.store[resource] || 0;
        }
        return Math.max(0, amount);
    }

    hubCanReactNow(room) {
        if (!this.hub || this.hub.length < 2) return false;
        const structMem = room.memory._structureMemory;
        return this.hub.every(lab => {
            const mem = lab && structMem && structMem[lab.id];
            return mem && (lab.store[mem.itemNeeded] || 0) >= LAB_REACTION_MINERAL;
        });
    }

    // Assigned recipe is already sitting in the hub pair (itemNeeded matches
    // and each lab holds a reaction's worth, or the stores themselves hold
    // both reagents). Used so manageBoostProduction cannot idle a loaded hub.
    hubReadyForRecipe(room, boost) {
        const components = BOOST_COMPONENTS[boost];
        if (!components || components.length < 2 || !this.hub || this.hub.length < 2) return false;
        if (this.hubCanReactNow(room) && this.pairHoldsRecipe(this.hub, components)) return true;
        const a = this.hub[0] && this.hub[0].store;
        const b = this.hub[1] && this.hub[1].store;
        if (!a || !b) return false;
        const min = typeof LAB_REACTION_MINERAL === 'number' ? LAB_REACTION_MINERAL : 5;
        const direct = (a[components[0]] || 0) >= min && (b[components[1]] || 0) >= min;
        const swapped = (a[components[1]] || 0) >= min && (b[components[0]] || 0) >= min;
        return direct || swapped;
    }

    inReactionRange(lab) {
        if (!lab || !this.hub || this.hub.length < 2) return false;
        return lab.pos.getRangeTo(this.hub[0]) <= REACTION_RANGE
            && lab.pos.getRangeTo(this.hub[1]) <= REACTION_RANGE;
    }

    isProductionOutputLab(lab, hubIds, structMem) {
        if (!lab || !hubIds || hubIds.includes(lab.id)) return false;
        const mem = (structMem && structMem[lab.id]) || lab.memory;
        // Inline labFlagBlocked (powerPlan): identical rule, no cross-module
        // call in this hot loop. Flag check stays before inReactionRange's
        // getRangeTo calls so blocked labs never pay for range math.
        if (mem && (mem.unboost || mem.itemNeeded || mem.neededBoost || mem.paused)) return false;
        return this.inReactionRange(lab);
    }

    isReadyReactionSecondary(lab, hubIds, structMem, producingBoost) {
        if (!this.isProductionOutputLab(lab, hubIds, structMem)) return false;
        if (lab.cooldown) return false;
        if (lab.mineralType && lab.mineralType !== producingBoost) return false;
        const product = lab.store[producingBoost] || 0;
        if (product > 0 && lab.store.getFreeCapacity(producingBoost) < LAB_REACTION_MINERAL) return false;
        return true;
    }

    hasProductionOutput(room, labs) {
        const hubIds = this.primaryLabs[room.name];
        if (!hubIds) return false;
        const structMem = room.memory._structureMemory;
        return labs.some(lab => this.isProductionOutputLab(lab, hubIds, structMem));
    }

    inputsStillViable(room, boost) {
        if (this.hubCanReactNow(room)) return true;
        const components = BOOST_COMPONENTS[boost];
        if (!components || !components.length) return false;
        const ready = components.every(input => this.getAvailableInput(room, input) >= this.getInputStopThreshold(room, input));
        const waiting = room.memory.labProductionWaiting;
        if (ready) {
            if (waiting && waiting.boost === boost) delete room.memory.labProductionWaiting;
            return true;
        }
        // Chosen cook, reagents not here yet. Hold it for one terminal send
        // instead of flipping to whatever other recipe has inputs.
        if (room.memory.producingBoost === boost && waiting && waiting.boost === boost && waiting.until > Game.time) {
            return true;
        }
        return false;
    }

    isUpgradeBoost(boost) {
        return !!(typeof BOOST_USE !== 'undefined' && BOOST_USE && BOOST_USE.upgrade
            && BOOST_USE.upgrade.indexOf(boost) !== -1);
    }

    // Staging room under one wave, or no staging room and the empire is
    // still under the production cutoff. A full local stockpile does not
    // take the job.
    boostShort(room, boost) {
        if (!boost || warehouseAmount(room, boost) >= this.getProductionCutoff(boost)) return false;
        let name = null;
        let wave = 0;
        try {
            const plan = require('siegeReserve');
            name = plan.activeStagingRoom();
            const stock = require('termKeep').combatWorkingStock(boost) || 0;
            wave = stock > 0 ? Math.ceil(stock / 2) : (plan.HEAL_WAVE || 0);
        } catch (e) {
            name = null;
        }
        if (name && typeof Game !== 'undefined' && Game.rooms && Game.rooms[name]) {
            return (warehouseAmount(Game.rooms[name], boost) || 0) < (wave || 0);
        }
        return this.empireAmount(boost) < this.getProductionCutoff(boost);
    }

    findBoostToProduce(room) {
        if (room._boostPickTick === Game.time) return room._boostPick;
        const pick = (boost) => {
            room._boostPickTick = Game.time;
            room._boostPick = boost;
            return boost;
        };
        const waiting = room.memory.labProductionWaiting;
        if (waiting && waiting.boost && waiting.until > Game.time
            && warehouseAmount(room, waiting.boost) < this.getProductionCutoff(waiting.boost)
            && !this.empireStockWouldSkip(room, waiting.boost)) {
            // Reagents are still in flight. A recipe that becomes ready
            // this tick does not steal the labs before that send lands.
            return pick(waiting.boost);
        }
        const priority = this.tryPriority(room);
        // A priority pick that setupProduction would refuse as empire-filled
        // must not win here: it leaves producingBoost unset and idles a loaded hub.
        if (priority && !this.isDeadRecipe(room, priority)
            && !this.empireStockWouldSkip(room, priority)) return pick(priority);
        const boostList = uniqueProduceBoosts();
        if (goOverCap[room.name]) {
            let belowBase = false;
            for (let i = 0; i < boostList.length; i++) {
                if (warehouseAmount(room, boostList[i]) < BOOST_AMOUNT(room, boostList[i])) {
                    belowBase = true;
                    break;
                }
            }
            if (belowBase) delete goOverCap[room.name];
        }
        const goals = this.priorityGoalStocks(room);
        const scored = [];
        for (let i = 0; i < boostList.length; i++) {
            const boost = boostList[i];
            const cutOff = this.getProductionCutoff(boost);
            const stored = warehouseAmount(room, boost);
            if (stored >= cutOff) continue;
            if (!goOverCap[room.name] && getRoomKeepAmount(room, boost) < cutOff
                && this.empireHoldsEnough(boost, cutOff, goals)) continue;
            scored.push({boost, deficit: cutOff - stored});
        }
        if (!scored.length) {
            goOverCap[room.name] = 1;
            return pick(null);
        }
        scored.sort((a, b) => b.deficit - a.deficit);
        const held = room.memory.labProductionWaiting;
        if (held && held.boost && held.until > Game.time) {
            for (let i = 0; i < scored.length; i++) {
                if (scored[i].boost === held.boost) return pick(held.boost);
            }
        }
        for (let i = 0; i < scored.length; i++) {
            if (this.checkForInputs(room, scored[i].boost)) return pick(scored[i].boost);
        }
        // No local reagents. Commit to the largest gap whose inputs exist
        // somewhere (another room's stock, or a room cooking them) so
        // terminals can ship them. A gap with no inputs anywhere is skipped:
        // committing to it parked 9 rooms on G for days.
        for (let i = 0; i < scored.length; i++) {
            const boost = scored[i].boost;
            if (this.isDeadRecipe(room, boost)) continue;
            if (this.inputsReachable(room, boost)) return pick(boost);
        }
        return pick(null);
    }

    // Rooms whose labs are cooking `resource` right now (not a dry hold).
    roomsCooking(resource) {
        if (cookingTick !== Game.time || !cookingSet) {
            cookingTick = Game.time;
            cookingSet = Object.create(null);
            const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
            for (let i = 0; i < names.length; i++) {
                const r = Game.rooms[names[i]];
                const mem = r && r.memory;
                const b = mem && mem.producingBoost;
                if (!b) continue;
                const w = mem.labProductionWaiting;
                if (w && w.boost === b) continue;
                cookingSet[b] = (cookingSet[b] || 0) + 1;
            }
        }
        return cookingSet[resource] || 0;
    }

    // One input can reach this room: it is here, another room can export
    // enough to ship, or another room is cooking it (non-dry). Locked keep
    // in a far warehouse does not count as reachable.
    inputReachable(room, resource) {
        const local = this.getAvailableInput(room, resource);
        if (local >= this.getInputStopThreshold(room, resource)) return true;
        let total = 0;
        let own = 0;
        try {
            const gov = require('module.reactionGovernor');
            if (typeof gov.reagentSupply === 'function') total = gov.reagentSupply(resource) || 0;
            else total = this.empireAmount(resource) || 0;
        } catch (e) {
            total = this.empireAmount(resource) || 0;
        }
        try {
            own = require('termTransfers').getTerminalExportable(room, resource) || 0;
        } catch (e) {
            own = 0;
        }
        const elsewhere = Math.max(0, total - own);
        if (elsewhere >= this.getInputStartThreshold(room, resource)) return true;
        return this.roomsCooking(resource) > 0;
    }

    inputsReachable(room, boost) {
        const components = BOOST_COMPONENTS[boost];
        if (!components || !components.length) return false;
        for (let i = 0; i < components.length; i++) {
            if (!this.inputReachable(room, components[i])) return false;
        }
        return true;
    }

    isDeadRecipe(room, boost) {
        const dead = room && room.memory && room.memory._labDead;
        if (!dead || !boost) return false;
        const until = dead[boost];
        if (!until) return false;
        if (until <= Game.time) {
            delete dead[boost];
            if (!Object.keys(dead).length) delete room.memory._labDead;
            return false;
        }
        // Held for the full DEAD_TTL even when reagents are back, so the same
        // recipe is not re-picked on the tick its inputs land.
        return true;
    }

    // Returns true when run() should stop for this tick. Only acts on a cook
    // that is waiting for reagents (labProductionWaiting on the current
    // recipe) with nothing to react in the hub. Labs holding or reserved for
    // boosts, or a staged wave hold, keep the cook untouched.
    dryHold(room, labs) {
        const boost = room.memory.producingBoost;
        const waiting = room.memory.labProductionWaiting;
        if (!boost || !waiting || waiting.boost !== boost) return false;
        if (this.hub && this.hubCanReactNow(room)) return false;
        if (this.checkForInputs(room, boost)) return false;
        if (waiting.checkAt && waiting.checkAt > Game.time) return true;
        waiting.checkAt = Game.time + DRY_RECHECK;
        // Keep the hold visible to inputsStillViable and the lb invariant.
        if (!(waiting.until > waiting.checkAt)) waiting.until = waiting.checkAt;
        if (this.productionHeldForBoost(room, labs)) return true;
        const age = Math.max(0, Game.time - (waiting.since || Game.time));
        // Recheck tick: an empire-filled recipe is halted, not held.
        if (this.empireStockWouldSkip(room, boost)) {
            this.haltRecipe(room, 'Empire stock filled.');
            return true;
        }
        // Still reachable on this recheck: let the caller retarget and stop-check.
        if (age < DRY_MAX_AGE && this.inputsReachable(room, boost)) return false;
        this.dropDeadCook(room, boost, age);
        return true;
    }

    // A cook with no busy lab and no reaction-ready hub for IDLE_COOK_TICKS
    // is stuck. Mark the recipe dead and clear the hub so the governor can
    // reassign. Returns true when run() should stop for this tick.
    idleCookWatchdog(room, labs) {
        const boost = room.memory.producingBoost;
        if (!boost || this.hubCanReactNow(room)) {
            delete room.memory._cookIdle;
            return false;
        }
        let busy = false;
        for (let i = 0; i < labs.length; i++) {
            if (labs[i] && labs[i].cooldown) {
                busy = true;
                break;
            }
        }
        if (busy) {
            delete room.memory._cookIdle;
            return false;
        }
        // Kept in room memory so the marker survives a global reset and
        // never leaks between rooms or runs.
        const since = room.memory._cookIdle;
        if (!since || since.boost !== boost) {
            room.memory._cookIdle = {boost: boost, since: Game.time};
            return false;
        }
        if (Game.time - since.since < IDLE_COOK_TICKS) return false;
        delete room.memory._cookIdle;
        if (!room.memory._labDead) room.memory._labDead = {};
        room.memory._labDead[boost] = Game.time + DEAD_TTL;
        deadDrops++;
        this.stopProduction(room, `Idle ${IDLE_COOK_TICKS} ticks with no reaction; dropping ${boost}.`);
        return true;
    }

    dropDeadCook(room, boost, age) {
        const components = BOOST_COMPONENTS[boost] || [];
        const missing = components.filter(c => !this.inputReachable(room, c));
        const why = missing.length ? `inputs ${missing.join(', ')} exist nowhere` : `inputs never arrived`;
        if (!room.memory._labDead) room.memory._labDead = {};
        room.memory._labDead[boost] = Game.time + DEAD_TTL;
        deadDrops++;
        this.stopProduction(room, `Dry ${age} ticks: ${why}.`);
        const assigned = this.assignedTarget(room);
        let next = null;
        if (assigned && assigned !== boost && !this.isDeadRecipe(room, assigned)
            && warehouseAmount(room, assigned) < this.getProductionCutoff(assigned)
            && !this.empireStockWouldSkip(room, assigned)
            && this.inputsReachable(room, assigned)) {
            next = assigned;
            this.noteAssignment(room, assigned);
        }
        if (!next) {
            const pick = this.findBoostToProduce(room);
            if (pick && pick !== boost && this.inputsReachable(room, pick)) next = pick;
        }
        if (next && this.hub && this.hub.length >= 2) {
            this.setupProduction(this.hub, next, room);
            log.a(`${roomLink(room.name)} dropped dry ${boost} (${why}, ${age} ticks) -> ${room.memory.producingBoost || 'none'}`);
        } else {
            runNext[room.name] = Game.time + DRY_RECHECK;
            log.a(`${roomLink(room.name)} dropped dry ${boost} (${why}, ${age} ticks); nothing reachable to cook, recheck in ${DRY_RECHECK}`);
        }
    }

    // A combat T3, or the staging room's wave of it, is still under the
    // amount labs are already cooking toward. Nuker ghodium waits.
    combatLeadShort() {
        let siege = null;
        try {
            siege = require('siegeReserve');
        } catch (e) {
            return false;
        }
        const lead = combatLeadNames(siege);
        const stagingName = siege.activeStagingRoom ? siege.activeStagingRoom() : null;
        const stage = stagingName && typeof Game !== 'undefined' && Game.rooms && Game.rooms[stagingName];
        for (let i = 0; i < lead.length; i++) {
            const boost = lead[i];
            if (!boost) continue;
            const wave = siege.waveAmount ? (siege.waveAmount(boost) || 0) : 0;
            if (stage && wave > 0 && (warehouseAmount(stage, boost) || 0) < wave) return true;
            const need = Math.max(wave, this.getProductionCutoff(boost) || 0);
            if (need > 0 && this.empireAmount(boost) < need) return true;
        }
        return false;
    }

    nukerEnergyOk(room) {
        if (!room) return false;
        try {
            if (require('module.energyGovernor').roomInEnergyRecovery(room)) return false;
        } catch (e) { /* recovery is a separate latch */
        }
        const key = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
        let energy = 0;
        if (room.storage && room.storage.store) energy += room.storage.store[key] || 0;
        if (room.terminal && room.terminal.store) energy += room.terminal.store[key] || 0;
        return energy >= 25000;
    }

    nukerMineralOk() {
        const amt = (resource) => {
            try {
                return require('termKeep').warehouseEmpireAmount(resource) || 0;
            } catch (e) {
                return 0;
            }
        };
        const zk = typeof RESOURCE_ZYNTHIUM_KEANITE !== 'undefined' ? RESOURCE_ZYNTHIUM_KEANITE : 'ZK';
        const ul = typeof RESOURCE_UTRIUM_LEMERGITE !== 'undefined' ? RESOURCE_UTRIUM_LEMERGITE : 'UL';
        if (amt(zk) >= 500 && amt(ul) >= 500) return true;
        const bases = [
            typeof RESOURCE_ZYNTHIUM !== 'undefined' ? RESOURCE_ZYNTHIUM : 'Z',
            typeof RESOURCE_KEANIUM !== 'undefined' ? RESOURCE_KEANIUM : 'K',
            typeof RESOURCE_UTRIUM !== 'undefined' ? RESOURCE_UTRIUM : 'U',
            typeof RESOURCE_LEMERGIUM !== 'undefined' ? RESOURCE_LEMERGIUM : 'L',
        ];
        for (let i = 0; i < bases.length; i++) {
            if (amt(bases[i]) < 1000) return false;
        }
        return true;
    }

    // Small G floor for empty nukers. Checked after combat and before an
    // optional T3 (upgrade and the rest of the peace list).
    nukerGhodiumPick(room) {
        let planMod = null;
        let siege = null;
        try {
            planMod = require('module.reactionPlan');
            siege = require('siegeReserve');
        } catch (e) {
            return null;
        }
        const g = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
        const state = siege.nukerGhodiumState();
        const which = planMod.nukerGhodiumTarget({
            unfilled: state.unfilled,
            onHand: state.onHand,
            batch: planMod.NUKER_G_BATCH,
            energyOk: this.nukerEnergyOk(room),
            mineralOk: this.nukerMineralOk(),
            combatOpen: false,
            ghodium: g,
        });
        if (!which) return null;
        if (this.checkForInputs(room, which)) return which;
        const made = this.findProducible(room, which, false, false);
        if (made) return made;
        return which;
    }

    tryPriority(room) {
        const held = room.memory.labProductionWaiting;
        if (held && held.boost && held.until > Game.time
            && warehouseAmount(room, held.boost) < this.getProductionCutoff(held.boost)
            && !this.empireStockWouldSkip(room, held.boost)) {
            return held.boost;
        }
        const gap = this.holdCookTarget(room);
        if (gap) return gap;
        // One compound for this room, chosen from the shared deficit list.
        // Fall through only when this room was not given a chain.
        const assigned = this.assignedTarget(room);
        const runAssigned = () => {
            if (!assigned || this.isDeadRecipe(room, assigned)
                || warehouseAmount(room, assigned) >= this.getProductionCutoff(assigned)) return null;
            // Do not return the assignment when the halt check already
            // considers empire stock filled — that start/halts every tick.
            if (this.empireStockWouldSkip(room, assigned)) return null;
            this.noteAssignment(room, assigned);
            const made = this.findProducible(room, assigned, true, true);
            if (made) return made;
            if (this.empireStockWouldSkip(room, assigned)) return null;
            return assigned;
        };
        // Combat chains keep the labs. Nuker G is the next floor, ahead of
        // an optional T3 the governor would otherwise start.
        const combatOpen = this.combatLeadShort();
        if (combatOpen) {
            const hit = runAssigned();
            if (hit) return hit;
        }
        const heal = this.healWaveTarget();
        if (heal && warehouseAmount(room, heal) < this.getProductionCutoff(heal)) {
            const made = this.findProducible(room, heal, true, true);
            if (made) return made;
            // Staging (or the empire) is still short. Do not fall through
            // to upgrade just because LHO2 and X are not in this room yet —
            // but only when those inputs can actually arrive. Returning a dry
            // XLHO2 here made E43S23 idle: setupProduction then skipped the
            // empire-filled heal T3 and never started the assigned LH cook
            // already loaded in the hub.
            if (!this.isDeadRecipe(room, heal) && this.inputsReachable(room, heal)) return heal;
        }
        if (!combatOpen) {
            const nuke = this.nukerGhodiumPick(room);
            if (nuke) return nuke;
            const hit = runAssigned();
            if (hit) return hit;
        }
        const priority = this.priorityList() || [];
        let combat = false;
        try {
            combat = require('siegeReserve').combatPriorityActive();
        } catch (e) {
            combat = typeof HOSTILES !== 'undefined' && HOSTILES && HOSTILES.length > 0;
        }
        for (let i = 0; i < priority.length; i++) {
            const boost = priority[i];
            if (combat && this.isUpgradeBoost(boost)) {
                const made = this.findProducible(room, boost, true, true);
                if (made) return made;
                continue;
            }
            const result = this.findProducible(room, boost, true, true);
            if (result) return result;
            if (combat && this.boostShort(room, boost)) return boost;
        }
        return null;
    }

    findProducible(room, boost, globalCheck = false, isGoal = false) {
        const components = BOOST_COMPONENTS[boost];
        if (!components || !components.length) return null;

        const cutoff = isGoal ? this.getProductionCutoff(boost) : this.getWorkingStock(boost);
        const current = (globalCheck && isGoal) ? warehouseEmpireAmount(boost)
            : (isGoal ? warehouseAmount(room, boost) : this.getAvailableInput(room, boost));
        if (current >= cutoff) return null;
        if (isGoal && warehouseAmount(room, boost) >= cutoff) return null;
        // Skip anything shouldStopProduction would immediately halt as filled.
        if (this.empireStockWouldSkip(room, boost)) return null;

        if (this.checkForInputs(room, boost)) return boost;

        for (let i = 0; i < components.length; i++) {
            const result = this.findProducible(room, components[i], false, false);
            if (result) return result;
        }
        return null;
    }

    assignedTarget(room) {
        try {
            return require('module.reactionGovernor').assignedBoost(room && room.name);
        } catch (e) {
            return null;
        }
    }

    noteAssignment(room, boost) {
        if (!room || !boost) return;
        const prev = room.memory._labAssign || room.memory.producingBoost;
        if (room.memory._labAssign === boost) return;
        room.memory._labAssign = boost;
        if (prev && prev !== boost) {
            log.a(`${roomLink(room.name)} lab assignment ${prev} → ${boost}`);
        }
    }

    getProductionCutoff(boost) {
        const room = this.room;
        const over = goOverCap[room.name] ? 1 : 0;
        if (room._labCutTick !== Game.time) {
            room._labCutTick = Game.time;
            room._labCut = Object.create(null);
        }
        const key = (boost || '') + '|' + over;
        if (Object.prototype.hasOwnProperty.call(room._labCut, key)) return room._labCut[key];
        const capNoncombatT3 = (resource, amount) => {
            if (!(amount > 0) || !resource) return amount;
            if (typeof BOOST_COMPONENTS === 'undefined' || !BOOST_COMPONENTS[resource]) return amount;
            try {
                const keep = require('termKeep');
                if (keep.isCombatT3Boost && keep.isCombatT3Boost(resource)) return amount;
            } catch (e) { /* missing keep: still cap a listed T3 */ }
            let t3 = false;
            if (typeof TIER_3_BOOSTS !== 'undefined' && TIER_3_BOOSTS) {
                t3 = TIER_3_BOOSTS.indexOf(resource) !== -1;
            }
            if (!t3) return amount;
            let cap = 5000;
            try {
                const gov = require('module.reactionGovernor');
                if (gov.NONCOMBAT_T3_TARGET > 0) cap = gov.NONCOMBAT_T3_TARGET;
            } catch (e) { /* default 5000 */ }
            return Math.min(amount, cap);
        };
        let base = 0;
        try {
            const gov = require('module.reactionGovernor');
            if (gov.isCombatResource(boost)) {
                const set = gov.setpoint(boost);
                if (set > 0) base = set;
            } else if (gov.intermediateInDemand(boost)) {
                const listed = BOOST_AMOUNT(room, boost);
                base = Math.min(listed > 0 ? listed : WORKING_STOCK, WORKING_STOCK);
            }
        } catch (e) { /* stockpile cutoff below */
        }
        if (!(base > 0)) base = capNoncombatT3(boost, BOOST_AMOUNT(room, boost));
        const cutoff = over ? base * GO_OVER_CAP_MULT : base;
        room._labCut[key] = cutoff;
        return cutoff;
    }

    // Ticks until an in-range output lab can accept runReaction. Busy boost
    // labs and labs holding the wrong mineral are not usable.
    soonestOutputCooldown(room, labs) {
        const hubIds = this.primaryLabs[room.name];
        if (!hubIds) return 0;
        const structMem = room.memory._structureMemory;
        const producing = room.memory.producingBoost;
        const rows = [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!this.isProductionOutputLab(lab, hubIds, structMem)) continue;
            if (lab.mineralType && lab.mineralType !== producing) continue;
            const product = lab.store[producing] || 0;
            if (product > 0 && lab.store.getFreeCapacity(producing) < LAB_REACTION_MINERAL) continue;
            rows.push({usable: true, cooldown: lab.cooldown || 0});
        }
        return soonestReactionCooldown(rows);
    }

    empireAmount(boost) {
        if (!boost) return 0;
        if (empireAmountTick + EMPIRE_AMOUNT_TTL < Game.time || !empireAmountBag) {
            empireAmountTick = Game.time;
            empireAmountBag = Object.create(null);
        }
        if (empireAmountBag[boost] === undefined) {
            empireAmountBag[boost] = warehouseEmpireAmount(boost) || 0;
        }
        return empireAmountBag[boost];
    }

    stagingHealStock(xl, lh) {
        let name = null;
        try {
            name = require('siegeReserve').activeStagingRoom();
        } catch (e) {
            return null;
        }
        if (!name || typeof Game === 'undefined' || !Game.rooms || !Game.rooms[name]) return null;
        return {
            xlho2: warehouseAmount(Game.rooms[name], xl) || 0,
            lho2: warehouseAmount(Game.rooms[name], lh) || 0,
        };
    }

    healWaveTarget() {
        try {
            const plan = require('siegeReserve');
            const xl = typeof RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE !== 'undefined'
                ? RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE : 'XLHO2';
            const lh = typeof RESOURCE_LEMERGIUM_ALKALIDE !== 'undefined'
                ? RESOURCE_LEMERGIUM_ALKALIDE : 'LHO2';
            const stock = this.stagingHealStock(xl, lh);
            // Cook LHO2 here when the staging room is short of it and this
            // room already holds LO and OH. Otherwise keep XLHO2 so the
            // terminal can ship LHO2 and X.
            if (stock && stock.xlho2 < plan.HEAL_WAVE && stock.lho2 < plan.HEAL_WAVE
                && this.checkForInputs(this.room, lh)) {
                stock.needsPrecursor = true;
            }
            const which = plan.healLabTarget(this.empireAmount(xl), this.empireAmount(lh), stock);
            if (which === 'XLHO2') return xl;
            if (which === 'LHO2') return lh;
        } catch (e) { /* labs still follow the normal list */
        }
        return null;
    }

    priorityList() {
        const war = typeof HOSTILES !== 'undefined' && HOSTILES && HOSTILES.length;
        const base = war ? LAB_WAR_PRIORITY : LAB_PEACE_PRIORITY;
        try {
            const plan = require('siegeReserve');
            if (plan.combatPriorityActive()) return plan.orderLabPriority(base, true);
        } catch (e) { /* keep the configured list */
        }
        return base;
    }

    priorityGoalStocks(room) {
        if (room._labGoalsTick === Game.time && room._labGoals) return room._labGoals;
        const list = this.priorityList() || [];
        let staging = null;
        try {
            staging = require('module.reactionGovernor').stagingDeficits();
        } catch (e) {
            staging = null;
        }
        const goals = [];
        for (let i = 0; i < list.length; i++) {
            const boost = list[i];
            goals.push({
                boost,
                empire: this.empireAmount(boost),
                cutoff: this.getProductionCutoff(boost),
                stagingShort: !!(staging && staging[boost]),
            });
        }
        room._labGoalsTick = Game.time;
        room._labGoals = goals;
        return goals;
    }

    precursorNeeded(room, boost) {
        return keepMakingPrecursor(
            this.priorityGoalStocks(room),
            boost,
            this.getAvailableInput(room, boost),
            this.getWorkingStock(boost),
            (goal, needle) => chainUses(BOOST_COMPONENTS, goal, needle),
            this.empireAmount(boost)
        );
    }

    empireHoldsEnough(boost, cutoff, goals) {
        if (!empireStockFilled(this.empireAmount(boost), cutoff)) return false;
        return !keepMakingPrecursor(
            goals,
            boost,
            this.getAvailableInput(this.room, boost),
            this.getWorkingStock(boost),
            (goal, needle) => chainUses(BOOST_COMPONENTS, goal, needle),
            this.empireAmount(boost)
        );
    }

    checkForInputs(room, boost) {
        const components = BOOST_COMPONENTS[boost];
        if (!components || !components.length) return false;
        return components.every(input => this.getAvailableInput(room, input) >= this.getInputStartThreshold(room, input));
    }

    setupProduction(hub, boost, room) {
        if (!hub || hub.length < 2) return;
        // Every start path must honor the same fill rule as the halt check.
        // Otherwise retargetIfInvalid can re-apply an assigned UO after a
        // reagent wait and flap every terminal cooldown.
        if (this.empireStockWouldSkip(room, boost)) return;
        const components = BOOST_COMPONENTS[boost];
        // Output-lab boost claims are not consulted. They must not block the hub.
        const reagents = planHubSetup(hub.map(lab => ({liveClaim: labHasLiveBoostClaim(lab)})), components);
        if (!reagents) return;
        const already = room.memory.producingBoost === boost;
        for (let i = 0; i < hub.length; i++) {
            const lab = hub[i];
            const mem = lab.memory;
            mem.itemNeeded = reagents[i];
            mem.room = room.name;
            clearStaleBoostClaim(mem);
        }
        room.memory.producingBoost = boost;
        delete room._labWaitUntil;
        if (!already) {
            productionTracker[this.room.name] = Game.time;
            // Demand is written even when the reagents are still elsewhere.
            // Hold this target for one terminal send so the next tick does
            // not pick a different recipe that happens to be on hand.
            if (this.checkForInputs(room, boost)) delete room.memory.labProductionWaiting;
            else {
                room.memory.labProductionWaiting = {
                    boost: boost,
                    since: Game.time,
                    until: Game.time + reagentShipWait(),
                };
            }
            log.a(`${roomLink(room.name)} starting production of ${boost} (inputs: ${components.join(', ')})`);
        }
    }

    cleanLabs(labs) {
        // Per-lab pass: refresh live owners, drop departed or missing ones, and
        // clear timed-out civilian claims. Leaked creep-side claims then close
        // through the lifecycle owner on its own cadence.
        const claims = require('module.boostClaim');
        const room = this.room;
        const now = Game.time;
        const bag = room && room.memory && room.memory._structureMemory;
        const list = labs || [];
        for (let i = 0; i < list.length; i++) {
            const lab = list[i];
            if (!lab) continue;
            const mem = (lab.memory && lab.memory.neededBoost) ? lab.memory : (bag && bag[lab.id]);
            if (!mem || !mem.neededBoost) continue;
            const roomName = (lab.room && lab.room.name) || (room && room.name);
            claims.sweep(mem, roomName, {dropMissing: true, refresh: true, now: now});
        }
        claims.releaseIdleWorkers(room, IDLE_HOLD_FLAGS, now);
        require('module.boostLifecycle').sweep();
    }

    reactionTimeOf(boost) {
        if (typeof REACTION_TIME !== 'undefined' && REACTION_TIME && REACTION_TIME[boost]) {
            return REACTION_TIME[boost];
        }
        return 0;
    }

    // A claim that still has an owner, or has not reached boostUntil.
    boostRequestLive(room, labs) {
        const structMem = room.memory._structureMemory;
        const now = Game.time;
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab) continue;
            const mem = (lab.memory && lab.memory.neededBoost) ? lab.memory
                : (structMem && structMem[lab.id]);
            if (!mem || !mem.neededBoost) continue;
            if (labHasLiveBoostClaim(lab)) return true;
            if (!claimExpired({
                neededBoost: mem.neededBoost,
                boostUntil: mem.boostUntil,
                requested: mem.requested,
                amount: mem.amount,
            }, now)) return true;
        }
        return false;
    }

    outputBatchCooling(room, labs, hubIds) {
        const structMem = room.memory._structureMemory;
        let n = 0;
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!this.isProductionOutputLab(lab, hubIds, structMem)) continue;
            if (!lab.cooldown) return false;
            n++;
        }
        return n > 0;
    }

    pairHoldsRecipe(pair, components) {
        if (!pair || pair.length < 2 || !components) return false;
        const a = pair[0].memory && pair[0].memory.itemNeeded;
        const b = pair[1].memory && pair[1].memory.itemNeeded;
        return a === components[0] && b === components[1];
    }

    findAltPair(room, anchor, labs) {
        const key = anchor[0].id + '~' + anchor[1].id + '~' + labs.length;
        if (room._labAltKey === key) return room._labAltPair;
        const ids = [];
        const byId = Object.create(null);
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab) continue;
            ids.push(lab.id);
            byId[lab.id] = lab;
        }
        const pairIds = secondReagentPair(ids, [anchor[0].id, anchor[1].id], (a, b) => {
            const la = byId[a];
            const lb = byId[b];
            if (!la || !lb || !la.pos || !lb.pos || !la.pos.getRangeTo) return 99;
            return la.pos.getRangeTo(lb);
        }, REACTION_RANGE);
        const pair = pairIds ? [byId[pairIds[0]], byId[pairIds[1]]] : null;
        room._labAltKey = key;
        room._labAltPair = pair;
        return pair;
    }

    rotationCpuOk() {
        const cpu = Game.cpu;
        if (!cpu) return true;
        if (cpu.bucket != null && cpu.bucket < 3000) return false;
        const limit = cpu.limit || 0;
        if (limit && cpu.getUsed && cpu.getUsed() > limit * 0.85) return false;
        return true;
    }

    // Move itemNeeded onto `pair` and off every other lab. Does not touch
    // neededBoost, so an output claim survives a reagent swap.
    assignReagentPair(pair, components, room, spin) {
        if (!pair || pair.length < 2 || !components || components.length < 2) return false;
        for (let i = 0; i < 2; i++) {
            if (labHasLiveBoostClaim(pair[i])) return false;
        }
        const active = Object.create(null);
        active[pair[0].id] = 1;
        active[pair[1].id] = 1;
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || active[lab.id]) continue;
            const mem = lab.memory;
            if (!mem || !mem.itemNeeded) continue;
            if (labHasLiveBoostClaim(lab)) continue;
            mem.itemNeeded = undefined;
            delete mem.spinCap;
        }
        for (let i = 0; i < 2; i++) {
            const mem = pair[i].memory;
            mem.itemNeeded = components[i];
            mem.room = room.name;
            if (spin) mem.spinCap = SPIN_REAGENT_CAP;
            else delete mem.spinCap;
            clearStaleBoostClaim(mem);
        }
        return true;
    }

    syncReagentPair(room, labs) {
        const anchor = (this.anchor && this.anchor.length >= 2) ? this.anchor : this.getLabHub(room);
        this.anchor = anchor;
        if (!anchor || anchor.length < 2) return anchor;
        const boost = room.memory.producingBoost;
        const components = boost && typeof BOOST_COMPONENTS !== 'undefined' && BOOST_COMPONENTS[boost];
        if (!components || components.length < 2) {
            this.hub = anchor;
            this.primaryLabs[room.name] = anchor.map(l => l.id);
            return anchor;
        }
        const alt = this.findAltPair(room, anchor, labs);
        if (!room._labSpin) room._labSpin = {active: 0, since: 0, mark: 0, boost: ''};
        const spin = room._labSpin;
        if (spin.boost !== boost) {
            spin.boost = boost;
            spin.active = (this.pairHoldsRecipe(alt, components) && !this.pairHoldsRecipe(anchor, components)) ? 1 : 0;
            spin.since = Game.time;
            spin.mark = productionTracker[room.name] || 0;
        }
        const time = this.reactionTimeOf(boost);
        const boostLive = this.boostRequestLive(room, labs);
        const hot = !this.rotationCpuOk();
        const activePair = (spin.active === 1 && alt) ? alt : anchor;
        this.hub = activePair;
        const hubIds = activePair.map(l => l.id);
        this.primaryLabs[room.name] = hubIds;
        let batchCooling = false;
        if (!(hot && spin.active !== 1)) batchCooling = this.outputBatchCooling(room, labs, hubIds);
        const producedSince = (productionTracker[room.name] || 0) > (spin.mark || 0);
        let next = chooseReagentPair({
            reactionTime: time,
            boostLive: boostLive,
            hasAlt: !!(alt && !(hot && spin.active !== 1)),
            batchCooling: batchCooling,
            active: spin.active === 1 ? 1 : 0,
            since: spin.since,
            now: Game.time,
            producedSince: producedSince,
        });
        if (next === 1 && !alt) next = 0;
        let pair = next === 1 ? alt : anchor;
        const spinning = next === 1;
        const keepCap = !spinning && !!(alt && isSlowReaction(time) && !boostLive && !hot);
        if (spin.active !== next || !this.pairHoldsRecipe(pair, components)) {
            const wrote = this.assignReagentPair(pair, components, room, spinning || keepCap);
            if (wrote) {
                if (spin.active !== next) {
                    spin.since = Game.time;
                    spin.mark = productionTracker[room.name] || 0;
                }
                spin.active = next;
            } else if (this.pairHoldsRecipe(anchor, components) || this.assignReagentPair(anchor, components, room, false)) {
                pair = anchor;
                spin.active = 0;
            } else {
                pair = activePair;
            }
        } else {
            for (let i = 0; i < pair.length; i++) {
                const mem = pair[i].memory;
                if (!mem) continue;
                if (spinning || keepCap) {
                    if (mem.spinCap !== SPIN_REAGENT_CAP) mem.spinCap = SPIN_REAGENT_CAP;
                } else if (mem.spinCap) delete mem.spinCap;
            }
        }
        this.hub = pair;
        this.primaryLabs[room.name] = pair.map(l => l.id);
        return pair;
    }

    // One output lab stays off the reaction and boost lists once 10 labs are up.
    markUnboostLab(room, labs) {
        const anchorIds = room._labHubIds || [];
        if (!labs || labs.length < 10) {
            if (room._unboostId) {
                const structMem = room.memory._structureMemory;
                const mem = structMem && structMem[room._unboostId];
                if (mem && mem.unboost) delete mem.unboost;
                room._unboostId = undefined;
            }
            return;
        }
        let chosen = null;
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || anchorIds.indexOf(lab.id) >= 0) continue;
            if (!chosen || lab.id > chosen.id) chosen = lab;
        }
        if (!chosen) return;
        if (room._unboostId === chosen.id && chosen.memory && chosen.memory.unboost) return;
        for (let i = 0; i < labs.length; i++) {
            const mem = labs[i] && labs[i].memory;
            if (!mem) continue;
            if (labs[i].id === chosen.id) mem.unboost = 1;
            else if (mem.unboost) delete mem.unboost;
        }
        room._unboostId = chosen.id;
    }

    getLabHub(room) {
        if (room._labHubPairTick === Game.time) {
            this.primaryLabs[room.name] = room._labHubIds;
            return room._labHubPair;
        }
        const remember = (pair) => {
            room._labHubPairTick = Game.time;
            room._labHubPair = pair;
            room._labHubIds = pair ? pair.map(l => l.id) : undefined;
            this.primaryLabs[room.name] = room._labHubIds;
            return pair;
        };
        // C4: plan.anchors.lab first.
        let labXY = null;
        try {
            const res = require('planDoc').getLabHub(room);
            labXY = res && res.hub;
        } catch (e) {
            labXY = room.memory.labHub;
        }
        if (!labXY) return remember(null);

        const labs = activeLabs(room);
        const hubLabs = [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (lab.pos.x === labXY.x && (lab.pos.y === labXY.y || lab.pos.y === labXY.y + 1)) {
                hubLabs.push(lab);
            }
        }

        if (hubLabs.length >= 2) {
            hubLabs.sort((a, b) => a.pos.y - b.pos.y || a.pos.x - b.pos.x);
            return remember(hubLabs.slice(0, 2));
        }

        const sites = room.constructionSites || [];
        let hubSites = 0;
        for (let i = 0; i < sites.length; i++) {
            const s = sites[i];
            if (s.structureType === STRUCTURE_LAB && s.pos.x === labXY.x
                && (s.pos.y === labXY.y || s.pos.y === labXY.y + 1)) {
                hubSites++;
            }
        }

        // Hub pair still building — keep anchor to avoid re-running the expensive search.
        if (hubLabs.length + hubSites > 0) return remember(null);

        // Labs exist elsewhere but not at the anchor — recover a vertical pair if possible.
        if (labs.length >= 2) {
            for (let i = 0; i < labs.length; i++) {
                const lab = labs[i];
                for (let j = 0; j < labs.length; j++) {
                    if (i === j) continue;
                    const partner = labs[j];
                    if (partner.pos.x === lab.pos.x && partner.pos.y === lab.pos.y + 1) {
                        try {
                            require('planAnchors').commitLabHub(room, {x: lab.pos.x, y: lab.pos.y}, true);
                        } catch (e) {
                            room.memory.labHub = {x: lab.pos.x, y: lab.pos.y};
                            room.memory.labHubPartial = true;
                        }
                        const pair = [lab, partner].sort((a, b) => a.pos.y - b.pos.y || a.pos.x - b.pos.x);
                        return remember(pair);
                    }
                }
            }
        }

        if (room.labs.length) {
            try {
                const plan = room.memory.plan;
                if (plan && plan.anchors) {
                    plan.anchors.lab = null;
                    plan.anchors.labPartial = false;
                }
            } catch (e) { /* ignore */
            }
            delete room.memory.labHub;
            delete room.memory.labHubPartial;
        }
        return remember(null);
    }
}

// seg30 `labs`: empire lab uptime and dry holds (one walk on the stats tick).
LabManager.stats = function () {
    const out = {
        active: 0, idle: 0, cookingRooms: 0, cookRooms: 0, boostRooms: 0,
        dryRooms: 0, stuckWaits: 0, oldestWaitTicks: 0, deadDrops: deadDrops,
    };
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room || !room.labs || !room.labs.length) continue;
        let busy = 0;
        for (let j = 0; j < room.labs.length; j++) {
            const lab = room.labs[j];
            if (lab && (lab.cooldown || 0) > 0) busy++;
        }
        out.active += busy;
        out.idle += room.labs.length - busy;
        const role = roomLabRole(room);
        if (role === 'boost') {
            out.boostRooms++;
        } else {
            if (role === 'cook') out.cookRooms++;
            if (busy) out.cookingRooms++;
        }
        const mem = room.memory || {};
        const w = mem.labProductionWaiting;
        if (mem.producingBoost && w && w.boost === mem.producingBoost) {
            out.dryRooms++;
            const age = Math.max(0, Game.time - (w.since || Game.time));
            if (age >= DRY_STUCK_AGE) out.stuckWaits++;
            if (age > out.oldestWaitTicks) out.oldestWaitTicks = age;
        }
    }
    return out;
};
LabManager.DRY_RECHECK = DRY_RECHECK;
LabManager.DRY_MAX_AGE = DRY_MAX_AGE;

profiler.registerClass(LabManager, 'LabManager');
module.exports = LabManager;
