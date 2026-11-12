/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pure lab and factory decisions. No Game or Memory access.
 *
 * Lab stock: stop a finished boost once the empire already holds the cutoff,
 * but keep a short local batch when a higher priority compound still needs it.
 * Overmind's Abathur skips a target the colony already has
 * (src/resources/Abathur.ts getReactionQueue). Hivemind's lab manager
 * prefers the product it has least of and caps T1
 * (src/empire/lab-manager.ts).
 *
 * Factory: one produce() batch is worth running only when every input and the
 * output have a known sell price and the output credits exceed the inputs.
 * Hivemind makes a commodity when the factory level matches and the components
 * are on hand (src/factory-manager.ts mayCreateCommodities). The price check
 * is the extra gate so a full tier-0 pile is not cooked into a loss.
 *
 * The ask is the one the market desk uses when the room has space: history
 * mean plus half a standard deviation (termMarketMath.aboveMarketAsk). The
 * median is only a fallback. An empty history row is not a price, including
 * the cache's placeholder 1.
 */

'use strict';

function empireStockFilled(empireAmount, cutoff) {
    return cutoff > 0 && empireAmount >= cutoff;
}

/**
 * Cooldown of the soonest lab that can still run the current reaction.
 * 0 means a lab is ready this tick, or no lab is usable (caller should
 * retarget instead of sleeping).
 * rows: {usable, cooldown}
 */
function soonestReactionCooldown(rows) {
    if (!rows || !rows.length) return 0;
    let best = Infinity;
    let saw = false;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.usable) continue;
        saw = true;
        const cd = row.cooldown || 0;
        if (cd < best) best = cd;
    }
    if (!saw) return 0;
    return best;
}

/**
 * True when `goal` is `needle` or is reacted from it. `components[product]`
 * is the list of direct reagents. `seen` stops a bad cycle.
 */
function chainUses(components, goal, needle, seen) {
    if (!goal || !needle) return false;
    if (goal === needle) return true;
    const parts = components && components[goal];
    if (!parts || !parts.length) return false;
    if (!seen) seen = Object.create(null);
    if (seen[goal]) return false;
    seen[goal] = 1;
    for (let i = 0; i < parts.length; i++) {
        if (chainUses(components, parts[i], needle, seen)) return true;
    }
    return false;
}

/**
 * Empire already has this compound, but a shorter priority goal still needs
 * a local working batch of it as a reagent.
 * goals: {boost, empire, cutoff}
 */
function keepMakingPrecursor(goals, needle, localAmount, workingStock, usesFn) {
    if (!(workingStock > 0) || !(localAmount < workingStock)) return false;
    if (!goals || !usesFn) return false;
    for (let i = 0; i < goals.length; i++) {
        const goal = goals[i];
        if (!goal || goal.boost === needle) continue;
        if (!(goal.cutoff > 0) || goal.empire >= goal.cutoff) continue;
        if (usesFn(goal.boost, needle)) return true;
    }
    return false;
}

/**
 * Sell price read from a MARKET_HISTORY row. Rooms with space list at the
 * history mean plus half a standard deviation. Median (the cache's `avg`)
 * is the fallback when that mean is missing. 0 means unknown.
 */
function listedSellPrice(data) {
    if (!data || !(Number(data.entries) > 0)) return 0;
    const mean = parseFloat(data.mean);
    const std = parseFloat(data.stdDev);
    let premium = 0;
    if (mean > 0) premium = mean + (std > 0 ? std / 2 : 0);
    const median = parseFloat(data.median) || parseFloat(data.avg);
    const floor = median > 0 ? median * 0.8 : 0;
    if (premium > 0) return Math.max(premium, floor);
    return median > 0 ? median : 0;
}

/**
 * Credits out minus credits in for one factory batch.
 * priceOf returns 0 when the price is unknown. Unknown is not a guess:
 * the caller skips the recipe.
 */
function batchMargin(recipe, priceOf) {
    if (!recipe || !(recipe.amount > 0) || !recipe.components || !priceOf) return null;
    const outPrice = priceOf(recipe.product);
    if (!(outPrice > 0)) return null;
    let cost = 0;
    const components = recipe.components;
    for (const key in components) {
        const qty = components[key];
        if (!(qty > 0)) continue;
        const price = priceOf(key);
        if (!(price > 0)) return null;
        cost += price * qty;
    }
    return outPrice * recipe.amount - cost;
}

/**
 * Best next-tier product the factory can run one batch of.
 * candidates: {resource, amount, components, cap}
 * stockOf(resource) is on-hand. priceOf as in batchMargin.
 * Returns the resource name, or null.
 */
function bestProfitableStep(candidates, priceOf, stockOf) {
    if (!candidates || !candidates.length || !priceOf || !stockOf) return null;
    let best = null;
    let bestMargin = 0;
    for (let i = 0; i < candidates.length; i++) {
        const row = candidates[i];
        if (!row || !row.resource || !(row.amount > 0) || !row.components) continue;
        const cap = row.cap > 0 ? row.cap : 0;
        if (cap && stockOf(row.resource) >= cap) continue;
        let ready = true;
        for (const key in row.components) {
            const qty = row.components[key];
            if (qty > 0 && stockOf(key) < qty) {
                ready = false;
                break;
            }
        }
        if (!ready) continue;
        const margin = batchMargin({
            product: row.resource,
            amount: row.amount,
            components: row.components,
        }, priceOf);
        if (!(margin > 0)) continue;
        if (!best || margin > bestMargin) {
            best = row.resource;
            bestMargin = margin;
        }
    }
    return best;
}

module.exports = {
    empireStockFilled,
    soonestReactionCooldown,
    chainUses,
    keepMakingPrecursor,
    listedSellPrice,
    batchMargin,
    bestProfitableStep,
};
