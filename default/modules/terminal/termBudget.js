/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Empire-wide terminal send energy budget and market credit budget.
 */

function termState() {
    if (!termState.mod) termState.mod = require('termState');
    return termState.mod;
}

const BUDGET_BASE = 60000;
const BUDGET_PER_TERMINAL = 15000;
const BUDGET_MIN = 20000;
const BUDGET_ENERGY_FRACTION = 0.35;

const CREDIT_FLOOR_FRACTION = 0.5;
const CREDIT_SPEND_WINDOW = 1000;
const CREDIT_SPEND_FRACTION = 0.005;
const CREDIT_SPEND_CAP = 1000000;

function getCreditFloor() {
    const credits = Game.market.credits || 0;
    const configured = typeof CREDIT_BUFFER !== 'undefined' ? CREDIT_BUFFER : 5000000;
    return Math.max(configured, Math.floor(credits * CREDIT_FLOOR_FRACTION));
}

function getSpendingAccount() {
    return Math.max(0, (Game.market.credits || 0) - getCreditFloor());
}

function getCreditBudget() {
    if (!Memory._banker) Memory._banker = {};
    const budget = Memory._banker.creditBudget;
    if (!budget || budget.tick + CREDIT_SPEND_WINDOW <= Game.time) {
        const credits = Game.market.credits || 0;
        Memory._banker.creditBudget = {
            tick: Game.time,
            total: Math.min(Math.floor(credits * CREDIT_SPEND_FRACTION), CREDIT_SPEND_CAP),
            spent: 0,
        };
    }
    return Memory._banker.creditBudget;
}

function canAffordCredits(cost, options = {}) {
    if (!cost) return true;
    const credits = Game.market.credits || 0;
    const floor = options.floor != null ? options.floor : getCreditFloor();
    if (credits - cost < floor) return false;
    if (options.emergency) return true;
    const trend = Memory._banker && Memory._banker.creditTrend;
    if (trend < 0 && !options.allowNegativeTrend) return false;
    const budget = getCreditBudget();
    return budget.spent + cost <= budget.total;
}

function recordCreditSpend(cost) {
    if (!cost) return;
    const budget = getCreditBudget();
    budget.spent += cost;
    if (Memory._banker && Memory._banker.spendingAccount != null) {
        Memory._banker.spendingAccount = Math.max(0, Memory._banker.spendingAccount - cost);
    }
}

function buildSendBudget() {
    let terminalRooms = 0;
    let totalTerminalEnergy = 0;

    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room?.terminal) continue;
        terminalRooms++;
        totalTerminalEnergy += room.terminal.store[RESOURCE_ENERGY] || 0;
    }

    let prevExpense = 0;
    const prev = global.prevTickTerminalEnergyExpense || {};
    for (const r in prev) prevExpense += prev[r] || 0;

    const scaled = BUDGET_BASE + terminalRooms * BUDGET_PER_TERMINAL;
    const energyCap = Math.floor(totalTerminalEnergy * BUDGET_ENERGY_FRACTION);
    let total;
    if (energyCap > 0) {
        total = Math.min(scaled, energyCap);
        total = Math.max(total, Math.min(BUDGET_MIN, energyCap));
    } else if (terminalRooms) {
        total = Math.min(scaled, BUDGET_MIN);
    } else {
        total = BUDGET_MIN;
    }

    if (prevExpense > total * 0.8) total = Math.floor(total * 0.85);

    return {tick: Game.time, total, spent: 0};
}

/**
 * Buy energy when the empire governor is off or this room is in recovery /
 * low liquid, credits are still above the buy buffer, and local batteries
 * at unpack yield cannot cover the raw gap. energyState is not the tripwire:
 * batteries can hold it at 1 while raw energy is short.
 */
function wantsEnergyBuy(view) {
    const v = view || {};
    if (!v.buy) return false;
    const buffer = v.buffer > 0 ? v.buffer : 0;
    if (!((v.credits || 0) > buffer)) return false;
    const gap = Math.max(0, (v.target || 0) - (v.raw || 0));
    const y = v.unpackYield > 0 ? v.unpackYield : 10;
    const cover = (v.batteries || 0) * y;
    if (gap > 0 && cover >= gap) return false;
    const low = !!v.lowLiquid || !!v.recovery || (typeof v.liquidGrade === 'number' && v.liquidGrade <= 1);
    if (!(v.govOff || low)) return false;
    return gap > 0 || low;
}

/**
 * Non-emergency mineral deals and sends have to leave the terminal's energy
 * at or above TERMINAL_ENERGY_BUFFER after the fee. A terminal sitting on
 * the buffer cannot pay a fee without dropping under it.
 */
function mineralFeeAllowed(terminalEnergy, fee, opts) {
    const o = opts || {};
    if (o.emergency) return true;
    const buffer = o.buffer > 0 ? o.buffer
        : (typeof TERMINAL_ENERGY_BUFFER === 'number' ? TERMINAL_ENERGY_BUFFER : 15000);
    const energy = +terminalEnergy || 0;
    const cost = fee > 0 ? fee : 0;
    if (energy <= buffer) return false;
    if (energy - cost < buffer) return false;
    // Storage and combined liquid floors. Callers pass a room, or the numbers.
    const hasNumbers = typeof o.storageEnergy === 'number' || typeof o.liquid === 'number';
    if (hasNumbers || o.room || o.recovery) {
        let gov = null;
        try {
            gov = require('module.energyGovernor');
        } catch (e) { /* floors optional */
        }
        if (gov && gov.lowLiquidAllows) {
            let view = {storageEnergy: o.storageEnergy, liquid: o.liquid, recovery: !!o.recovery};
            if (!hasNumbers && o.room && gov.roomLiquidView) {
                const seen = gov.roomLiquidView(o.room);
                view = {
                    storageEnergy: seen.storageEnergy,
                    liquid: seen.liquid,
                    recovery: !!o.recovery || !!seen.recovery,
                };
            }
            return gov.lowLiquidAllows({
                fee: cost,
                terminalEnergy: energy,
                terminalFloor: buffer,
                storageEnergy: view.storageEnergy,
                liquid: view.liquid,
                recovery: view.recovery,
            });
        }
    }
    return true;
}

function canAffordSend(energyCost, options = {}) {
    if (!energyCost) return true;
    // Capacity evacuation must not stall because the empire already spent the soft budget.
    if (options.emergency) return true;
    const budget = termState().ledger?.sendBudget;
    if (!budget) return true;
    return budget.spent + energyCost <= budget.total;
}

function recordSendCost(energyCost) {
    const budget = termState().ledger?.sendBudget;
    if (!budget || !energyCost) return;
    budget.spent += energyCost;
}

function recordMarketEnergyCost(roomName, energyCost, deal) {
    // Fee plus energy/battery cargo. The cargo used to leave storage with
    // only the fee in the expense ring. noteDealt stops the end-of-tick
    // transaction walk from counting that cargo again.
    let n = energyCost || 0;
    if (deal && deal.amount > 0) {
        try {
            const sinks = require('energySinks');
            const outgoing = deal.dir !== 'buy';
            n += sinks.marketPayloadDelta(deal.resource, deal.amount, outgoing);
            sinks.noteDealt(roomName, deal.resource, deal.amount);
        } catch (e) { /* boot */
        }
    }
    if (n && global.bumpEnergyExpense) global.bumpEnergyExpense('terminal', roomName, n);
    recordSendCost(energyCost);
}

try {
    require('tools.profiler').registerObject({
        buildSendBudget,
        canAffordSend,
        wantsEnergyBuy,
        mineralFeeAllowed,
        recordSendCost,
        recordMarketEnergyCost,
        getCreditFloor,
        getSpendingAccount,
        canAffordCredits,
        recordCreditSpend,
    }, 'TermBudget');
} catch (e) { /* node harness has no Screeps module map */
}

module.exports = {
    buildSendBudget,
    canAffordSend,
    wantsEnergyBuy,
    mineralFeeAllowed,
    recordSendCost,
    recordMarketEnergyCost,
    getCreditFloor,
    getSpendingAccount,
    canAffordCredits,
    recordCreditSpend,
};
